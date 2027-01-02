import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	type AdmitSelf,
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	forbidden,
	invalid,
	type KindName,
	nul,
	type PersonId,
	type PiRoamPrincipal,
	type ThingId,
	union,
	until,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	bindsServer,
	callerKey,
	callerOfPrincipal,
	Gives,
	OwnerAccess,
	placedFolder,
	ServerRuntime,
	ThingBlocks,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	MachineHosts,
	machineAvailable,
	machineGone,
	machineStatus,
	reconnectMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { outboundLifetime, untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import type { SavedConnectionGuard } from "../../shared/saved-connection/guard.server.ts";
import type { ProxmoxAuthConfig } from "./client.ts";
import { type ClusterId, ClusterKind } from "./contract.ts";
import { type Epoch, GuestEpoch, guestEpoch } from "./guest-lifecycle.ts";
import {
	GuestMachine,
	GuestMachineBinding,
	GuestMachineDraft,
	type GuestMachineId,
	GuestMachineWork,
} from "./guest-machine-contract.ts";
import { proxmoxPlugin } from "./plugin.ts";
import { type GuestAccountPin, inspectGuestAccount } from "./qga-account.server.ts";
import { type GuestEnvBackend, qgaExecutionEnv } from "./qga-env.ts";
import { inspectQgaGuest, sameQgaGuest } from "./qga-guest-pin.server.ts";
import { QGA_CANCEL_UNCONFIRMED, QGA_COMMAND_TIMEOUT } from "./qga-limits.ts";
import { cancelGuestRun, supervisedGuestRun } from "./qga-supervisor.server.ts";
import { qgaTransport } from "./qga-transport.server.ts";

const denied = () => forbidden("The Proxmox guest Machine needs live owner, source and Machine authority.");
const drift = () => new Error("The reviewed Proxmox guest, account or source changed; review it again.");
const Enrolled = proxmoxPlugin.thingValue(GuestMachine, "binding", {
	version: 1,
	schema: union([GuestMachineBinding, nul()]),
	empty: null,
});
const REVIEW_MS = 120_000;
const CHECK_MS = 3_000;
const MAX_ACTIVE = 16;
const MAX_PER_MACHINE = 4;

type SourceAccess = <T>(
	source: ClusterId,
	context: Context,
	run: (
		auth: ProxmoxAuthConfig,
		revision: string | null,
		guard: Pick<SavedConnectionGuard<unknown>, "signal" | "dispatch">,
	) => Promise<T>,
	publish: (result: T, context: Context) => Promise<void>,
) => Promise<T>;
type Acting = { workspace: WorkspaceId; principal: Extract<PiRoamPrincipal, { kind: "worker" }> };

function workGrant(self: AdmitSelf, workspace: WorkspaceId, machine: GuestMachineId, principal: PiRoamPrincipal) {
	if (principal.kind !== "worker") return constant(false);
	const caller = callerOfPrincipal(principal);
	const gives = self.get(Gives, { workspace, callerKey: callerKey(principal) });
	return self.derive([gives.state, gives.answers], ([state, answers]) => {
		const answer = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
		return (
			state.kind === "live" &&
			answer?.kind === GuestMachine.name &&
			answer.version === GuestMachine.contract.version &&
			machineAvailable(caller, answer)
		);
	});
}

export function serveGuestMachines(
	host: FacetHost<PiRoamPrincipal>,
	lifecyclePending: (source: ClusterId, vmid: number) => boolean,
	sourceAccess: <T>(
		source: ClusterId,
		context: Ctx<PiRoamPrincipal>,
		run: (
			auth: ProxmoxAuthConfig,
			revision: string | null,
			guard: Pick<SavedConnectionGuard<unknown>, "signal" | "dispatch">,
		) => Promise<T>,
		publish: (result: T, context: Context) => Promise<void>,
	) => Promise<T>,
) {
	const reviews = new Map<string, { binding: GuestMachineBinding; expires: number }>();
	type Target = { machine: GuestMachineId; source: ClusterId; vmid: number };
	const active = new Map<AbortController, Target & { reader: boolean }>();
	const connected = new Map<AbortController, Target>();
	let stopped = false;
	let runtime!: () => ServerRuntime;
	const withSource: SourceAccess = (source, context, run, publish) =>
		runtime().host.root((ctx) => sourceAccess(source, ctx, run, publish), context);

	const drop = (machine: GuestMachineId) =>
		runtime().host.root((ctx) => reconnectMachine(machine, ctx), BACKGROUND_CONTEXT);
	const retire = (match: (row: Target) => boolean) => {
		for (const [cancel, row] of active) if (match(row)) cancel.abort(drift());
		const closed = new Set<GuestMachineId>();
		for (const [cancel, row] of connected)
			if (match(row)) {
				closed.add(row.machine);
				cancel.abort(drift());
			}
		return closed;
	};
	async function check<T>(context: Context, fn: (bounded: Context) => Promise<T>) {
		const limit = outboundLifetime(context.abortSignal, {
			ms: CHECK_MS,
			message: "Guest Machine authority check timed out.",
		});
		try {
			const value = await untilAborted(limit.signal, () => fn(withAbortSignal(limit.signal, context)));
			limit.check();
			return value;
		} finally {
			limit.close();
		}
	}

	async function unblocked(ctx: Ctx<PiRoamPrincipal>, thing: ThingId, kind: KindName) {
		const blocks = await ctx.get(ThingBlocks, { thing, kind });
		const { block } = await until(blocks.judged, () => true, ctx);
		if (block !== null && bindsServer(block)) throw denied();
	}

	// Retiring an already-started run is not permission to start new work. It uses only an
	// unchanged, server-visible source, and the original guest, account and process proof.
	async function cleanupStanding(entry: GuestMachineBinding, context: Context) {
		await check(context, (bounded) =>
			runtime().host.root(async (ctx) => {
				const things = await ctx.get(Things, {});
				const key = callerKey({ kind: "server" });
				const [source, origin] = await Promise.all([
					things.answerOf({ workspace: entry.workspace, thing: entry.source, callerKey: key }, ctx),
					things.answerOf({ workspace: entry.sourceParent, thing: entry.source, callerKey: key }, ctx),
				]);
				if (
					source?.kind !== ClusterKind.name ||
					source.version !== ClusterKind.contract.version ||
					origin?.kind !== ClusterKind.name ||
					origin.version !== ClusterKind.contract.version ||
					origin.depth !== 0
				)
					throw denied();
				await unblocked(ctx, entry.source, ClusterKind.name);
			}, bounded),
		);
	}

	async function authority(
		owner: PersonId,
		workspace: WorkspaceId,
		source: ClusterId,
		context: Context,
		machine?: GuestMachineId,
		acting?: Acting,
	) {
		if (stopped) throw denied();
		return check(context, (bounded) =>
			runtime().host.root(async (ctx) => {
				const key = callerKey({ kind: "person", person: owner, name: "" });
				const owners = await ctx.get(OwnerAccess, { callerKey: key });
				const things = await ctx.get(Things, {});
				const [cluster, here] = await Promise.all([
					things.answerOf({ workspace, thing: source, callerKey: key }, ctx),
					things.answerOf({ workspace, thing: workspace, callerKey: key }, ctx),
				]);
				const parent = cluster?.depth === 0 ? workspace : here?.above?.[(cluster?.depth ?? 0) - 1];
				if (
					owners.state.value.kind !== "live" ||
					!owners.owner.value ||
					!parent ||
					cluster?.kind !== ClusterKind.name ||
					cluster.version !== ClusterKind.contract.version ||
					!cluster.ticks.includes("edit") ||
					!cluster.ticks.includes("use")
				)
					throw denied();
				await unblocked(ctx, source, ClusterKind.name);
				if (!machine && !here?.makes?.includes(GuestMachine.name)) throw denied();
				if (machine) {
					const answer = await things.answerOf(
						{ workspace, thing: machine, callerKey: callerKey({ kind: "server" }) },
						ctx,
					);
					if (
						answer?.kind !== GuestMachine.name ||
						answer.implements !== Machine.name ||
						answer.version !== GuestMachine.contract.version ||
						answer.depth !== 0
					)
						throw denied();
					await unblocked(ctx, machine, GuestMachine.name);
				}
				if (machine && acting) {
					const worker = callerKey(acting.principal);
					const [answer, endpoint] = await Promise.all([
						things.answerOf({ workspace: acting.workspace, thing: machine, callerKey: worker }, ctx),
						things.answerOf({ workspace: acting.workspace, thing: source, callerKey: worker }, ctx),
					]);
					if (
						answer?.kind !== GuestMachine.name ||
						answer.version !== GuestMachine.contract.version ||
						!machineAvailable(callerOfPrincipal(acting.principal), answer) ||
						endpoint?.kind !== ClusterKind.name ||
						endpoint.version !== ClusterKind.contract.version ||
						!endpoint.ticks.includes("use")
					)
						throw denied();
				}
				ctx.abortSignal?.throwIfAborted();
				return parent;
			}, bounded),
		);
	}

	const load = (machine: GuestMachineId, context: Context) =>
		check(context, (bounded) =>
			runtime().host.root(async (ctx) => {
				const store = await ctx.get(Enrolled["~owner"].Store, {});
				const row = await store.values.get(machine, ctx);
				if (!row?.value) throw denied();
				return row.value as GuestMachineBinding;
			}, bounded),
		);

	function readEpoch(source: ClusterId, vmid: number, context: Context) {
		return check(context, (bounded) =>
			runtime().host.root(async (ctx) => {
				if (lifecyclePending(source, vmid)) throw drift();
				const store = await ctx.get(GuestEpoch["~owner"].Store, {});
				const row = await store.values.get(source, ctx);
				if (lifecyclePending(source, vmid)) throw drift();
				return guestEpoch((row?.value ?? undefined) as Epoch | undefined, vmid);
			}, bounded),
		);
	}

	function guarded(
		auth: ProxmoxAuthConfig,
		guard: Pick<SavedConnectionGuard<unknown>, "signal" | "dispatch">,
		approve: (signal: AbortSignal) => Promise<void>,
	) {
		return {
			...auth,
			dispatch: ((start) => guard.dispatch(start, () => approve(guard.signal))) as ProxmoxAuthConfig["dispatch"],
		};
	}
	function sameAccount(a: GuestAccountPin, b: GuestAccountPin) {
		return (
			a.account === b.account &&
			a.uid === b.uid &&
			a.gid === b.gid &&
			a.boot === b.boot &&
			a.home === b.home &&
			a.switcher === b.switcher
		);
	}
	function approval(entry: GuestMachineBinding, context: Context, machine?: GuestMachineId, acting?: Acting) {
		return async (signal: AbortSignal) => {
			const bounded = withAbortSignal(signal, context);
			const parent = await authority(entry.owner, entry.workspace, entry.source, bounded, machine, acting);
			if (
				parent !== entry.sourceParent ||
				(entry.epoch ?? null) !== (await readEpoch(entry.source, entry.guest.vmid, bounded))
			)
				throw drift();
			if (machine) await load(machine, bounded);
		};
	}
	async function verify(
		entry: GuestMachineBinding,
		context: Context,
		machine?: GuestMachineId,
		acting?: Acting,
		commit?: () => Promise<void>,
	) {
		const approve = approval(entry, context, machine, acting);
		await approve(context.abortSignal ?? new AbortController().signal);
		await withSource(
			entry.source,
			context,
			async (auth, revision, guard) => {
				if (
					revision !== entry.revision ||
					!sameQgaGuest(entry, await inspectQgaGuest(guarded(auth, guard, approve), entry.guest, guard.signal))
				)
					throw drift();
				if (
					!sameAccount(
						entry.identity,
						await inspectGuestAccount(
							qgaTransport(auth, entry.guest, guard.dispatch, approve),
							entry.identity.account,
							guard.signal,
						),
					)
				)
					throw drift();
				if (!sameQgaGuest(entry, await inspectQgaGuest(guarded(auth, guard, approve), entry.guest, guard.signal)))
					throw drift();
			},
			async (_value, current) => {
				await approve(current.abortSignal ?? new AbortController().signal);
				current.abortSignal?.throwIfAborted();
				await commit?.();
			},
		);
	}

	async function execute(
		machine: GuestMachineId,
		entry: GuestMachineBinding,
		script: string,
		seconds: number,
		context: Context,
		acting?: Acting,
		options: { started?: () => void; timeoutMs?: number } = {},
	) {
		const life = new AbortController();
		const reader = options.started !== undefined;
		const pool = [...active.values()].filter((row) => row.reader === reader);
		if (pool.length >= MAX_ACTIVE || pool.filter((row) => row.machine === machine).length >= MAX_PER_MACHINE)
			throw denied();
		active.set(life, { machine, source: entry.source, vmid: entry.guest.vmid, reader });
		const deadline = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
		const current = withAbortSignal(deadline ? AbortSignal.any([life.signal, deadline]) : life.signal, context);
		const approve = approval(entry, current, machine, acting);
		async function cancel(runId: string, signal: AbortSignal) {
			// Cleanup is a new bounded invocation. The same saved connection and standing must still hold.
			const cleanup = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const canCancel = (signal: AbortSignal) => cleanupStanding(entry, withAbortSignal(signal, cleanup));
			await canCancel(signal);
			return withSource(
				entry.source,
				cleanup,
				async (auth, revision, guard) => {
					if (
						revision !== entry.revision ||
						!sameQgaGuest(
							entry,
							await inspectQgaGuest(guarded(auth, guard, canCancel), entry.guest, guard.signal),
						)
					)
						throw drift();
					return cancelGuestRun(
						qgaTransport(auth, entry.guest, guard.dispatch, canCancel),
						entry.identity,
						runId,
						guard.signal,
					);
				},
				async (_value, publish) => canCancel(publish.abortSignal ?? signal),
			);
		}
		try {
			await approve(current.abortSignal!);
			return await withSource(
				entry.source,
				BACKGROUND_CONTEXT,
				async (auth, revision, guard) => {
					const signal = AbortSignal.any([guard.signal, current.abortSignal!]);
					const inspect = async () => {
						if (
							revision !== entry.revision ||
							!sameQgaGuest(entry, await inspectQgaGuest(guarded(auth, guard, approve), entry.guest, signal))
						)
							throw drift();
					};
					await inspect();
					const watch = new AbortController();
					const watched = AbortSignal.any([watch.signal, signal]);
					const tracking = async () => {
						while (!watched.aborted) {
							await delay(2_000, undefined, { signal: watched });
							await approve(watched);
							await inspect();
						}
					};
					void tracking().catch((error) => {
						if (!watched.aborted) life.abort(error);
					});
					try {
						const result = await supervisedGuestRun({
							transport: qgaTransport(auth, entry.guest, guard.dispatch, approve),
							pin: entry.identity,
							script,
							seconds,
							signal,
							cancel,
							started: options.started,
						});
						await inspect();
						return result;
					} finally {
						watch.abort();
					}
				},
				async (_value, publish) => {
					current.abortSignal!.throwIfAborted();
					await approve(publish.abortSignal ?? current.abortSignal!);
					current.abortSignal!.throwIfAborted();
				},
			);
		} catch (error) {
			if (error instanceof Error && error.message === QGA_CANCEL_UNCONFIRMED)
				throw invalid("args", QGA_CANCEL_UNCONFIRMED);
			if (deadline?.aborted) throw invalid("args", QGA_COMMAND_TIMEOUT);
			throw error;
		} finally {
			active.delete(life);
			life.abort();
		}
	}

	function backend(
		machine: GuestMachineId,
		entry: GuestMachineBinding,
		acting?: Acting,
		lifetime = new AbortController(),
	) {
		const leases = new Map<string, { end: AbortController; done: Promise<unknown> }>();
		const run: GuestEnvBackend["run"] = (script, seconds, context, timeoutMs) =>
			execute(machine, entry, script, seconds, withAbortSignal(lifetime.signal, context), acting, { timeoutMs });
		async function hold(script: string, seconds: number, context: Context) {
			const id = randomUUID();
			const end = new AbortController();
			const ready = Promise.withResolvers<void>();
			const pending = execute(
				machine,
				entry,
				script,
				seconds,
				withAbortSignal(AbortSignal.any([end.signal, lifetime.signal]), BACKGROUND_CONTEXT),
				acting,
				{ started: ready.resolve },
			);
			leases.set(id, { end, done: pending });
			void pending.then(
				() => leases.delete(id),
				(error) => {
					leases.delete(id);
					ready.reject(error);
				},
			);
			try {
				await untilAborted(context.abortSignal, () => ready.promise);
				context.abortSignal?.throwIfAborted();
				return id;
			} catch (error) {
				end.abort();
				throw error;
			}
		}
		async function close(id: string) {
			const lease = leases.get(id);
			if (!lease) return false;
			const cancelled = new Error("Guest file reader closed.");
			lease.end.abort(cancelled);
			await lease.done.catch((error) => {
				if (error !== cancelled) throw error;
			});
			return true;
		}
		return { run, hold, close, stop: () => lifetime.abort() };
	}

	contribute(host, proxmoxPlugin.id("guest-machine-hosts"), (part) => {
		const server = part.registry(ServerRuntime);
		runtime = () => server.value;
		part.open(
			async () => null,
			() => {
				stopped = true;
				reviews.clear();
				retire(() => true);
			},
		);
		part.contribute(MachineHosts, {
			kind: GuestMachine.name,
			async connect(id, context) {
				const machine = id as GuestMachineId;
				const bounded = withAbortSignal(AbortSignal.timeout(20_000), context);
				const entry = await load(machine, bounded);
				await verify(entry, bounded, machine);
				const lifetime = new AbortController();
				connected.set(lifetime, { machine, source: entry.source, vmid: entry.guest.vmid });
				lifetime.signal.addEventListener("abort", () => connected.delete(lifetime), { once: true });
				const access = backend(machine, entry, undefined, lifetime);
				try {
					const env = qgaExecutionEnv(`rcarmo.proxmox:${machine}`, entry.identity.home, {
						run: access.run,
						hold: async (script, seconds, ctx) => {
							const lease = await access.hold(script, seconds, ctx);
							return {
								close: async () => {
									await access.close(lease);
								},
							};
						},
						close: async () => access.stop(),
					});
					const home = await placedFolder(env, entry.identity.home, bounded);
					if (!home.ok) throw denied();
					return {
						host: {
							env,
							home: home.value,
							uploads: `${home.value}/.local/share/pi-roam/uploads`,
							platform: "posix",
							hidden: [],
							fetch: async () => {
								throw denied();
							},
						},
						close: access.stop,
					};
				} catch (error) {
					access.stop();
					throw error;
				}
			},
		});
	});

	host.serve(
		GuestMachineDraft,
		({ workspace }, principal) => ({
			review: async ({ source, guest, account }, ctx) => {
				if (principal.kind !== "person") throw denied();
				const now = performance.now();
				for (const [key, review] of reviews) if (review.expires <= now) reviews.delete(key);
				if (reviews.size >= 64) throw denied();
				const owner = principal.person;
				const bounded = withAbortSignal(AbortSignal.timeout(20_000), ctx);
				const sourceParent = await authority(owner, workspace, source, bounded);
				const epoch = await readEpoch(source, guest.vmid, bounded);
				const approve = async (signal: AbortSignal) => {
					const live = withAbortSignal(signal, bounded);
					if (
						sourceParent !== (await authority(owner, workspace, source, live)) ||
						epoch !== (await readEpoch(source, guest.vmid, live))
					)
						throw drift();
				};
				const binding = await withSource(
					source,
					bounded,
					async (auth, revision, guard) => {
						const before = await inspectQgaGuest(guarded(auth, guard, approve), guest, guard.signal);
						const identity = await inspectGuestAccount(
							qgaTransport(auth, guest, guard.dispatch, approve),
							account,
							guard.signal,
						);
						if (!sameQgaGuest(before, await inspectQgaGuest(guarded(auth, guard, approve), guest, guard.signal)))
							throw drift();
						return { workspace, sourceParent, owner, source, revision, epoch, guest, ...before, identity };
					},
					async (_value, publish) => approve(publish.abortSignal ?? bounded.abortSignal!),
				);
				if (reviews.size >= 64) throw denied();
				const id = randomUUID();
				reviews.set(id, { binding, expires: performance.now() + REVIEW_MS });
				return {
					review: id,
					guest,
					account,
					uid: binding.identity.uid,
					gid: binding.identity.gid,
					home: binding.identity.home,
					registration: binding.registration,
				};
			},
		}),
		{
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({}) : deny("A signed-in person is required")),
		},
	);

	thingServer(host, GuestMachine, {
		policy: { restrict: {} },
		values: [Enrolled],
		making: async ({ input, by, workspace, thing }, ctx) => {
			const review = reviews.get(input.review);
			if (
				!review ||
				review.expires <= performance.now() ||
				by.kind !== "person" ||
				review.binding.owner !== by.person ||
				review.binding.workspace !== workspace
			)
				throw denied();
			reviews.delete(input.review);
			const bounded = withAbortSignal(AbortSignal.timeout(20_000), ctx);
			await verify(review.binding, bounded, undefined, undefined, async () => {
				bounded.abortSignal?.throwIfAborted();
				await Enrolled.start(thing, review.binding, ctx);
			});
		},
		implement: ({ thing, self, caller, workspace }) => {
			const binding = Enrolled.at(self, thing);
			return {
				status: machineStatus(self, thing),
				revoked: () => self.derive([binding.value], ([value]) => value === null),
				disconnect: async ({ mode }, ctx) => {
					if (
						caller.kind !== "person" ||
						ctx.principal?.kind !== "person" ||
						ctx.principal.person !== caller.person
					)
						throw denied();
					const entry = await load(thing, ctx);
					if (entry.owner !== caller.person || workspace !== entry.workspace) throw denied();
					const owner = await ctx.get(OwnerAccess, { callerKey: callerKey(ctx.principal) });
					if (owner.state.value.kind !== "live" || !owner.owner.value) throw denied();
					if (mode === "revoke") await binding.update(() => null, ctx);
					retire((row) => row.machine === thing);
					await drop(thing);
					return true;
				},
			};
		},
		deleted: async (thing, ctx) => {
			retire((row) => row.machine === thing);
			await machineGone(thing, ctx);
		},
	});

	host.serve(
		GuestMachineWork,
		({ workspace, machine }, principal, _admitted, self) => {
			let engine: ReturnType<typeof backend> | undefined;
			let entry: GuestMachineBinding | undefined;
			self.open(
				async () => null,
				() => engine?.stop(),
			);
			async function access(ctx: Context) {
				if (principal.kind !== "worker") throw denied();
				const acting = { workspace, principal };
				entry ??= await load(machine, ctx);
				await authority(entry.owner, entry.workspace, entry.source, ctx, machine, acting);
				engine ??= backend(machine, entry, acting);
				return { engine, entry };
			}
			return {
				info: async (ctx) => {
					const { entry } = await access(ctx);
					if (principal.kind !== "worker") throw denied();
					await verify(entry, withAbortSignal(AbortSignal.timeout(20_000), ctx), machine, {
						workspace,
						principal,
					});
					return { home: entry.identity.home, uploads: `${entry.identity.home}/.local/share/pi-roam/uploads` };
				},
				run: async ({ script, seconds, timeoutMs }, ctx) => {
					const result = await (await access(ctx)).engine.run(script, seconds, ctx, timeoutMs);
					return {
						exitCode: result.exitCode,
						stdout: Buffer.from(result.stdout).toString("base64"),
						stderr: Buffer.from(result.stderr).toString("base64"),
					};
				},
				hold: async ({ script, seconds }, ctx) => (await access(ctx)).engine.hold(script, seconds, ctx),
				close: async ({ lease }) => engine?.close(lease) ?? false,
			};
		},
		{
			admit: ({ workspace, machine }, principal, self) =>
				self.derive([workGrant(self, workspace, machine, principal)], ([allowed]) =>
					allowed ? allow({}) : deny("Guest Work requires live Machine Work"),
				),
		},
	);

	return {
		invalidateSource: (source: ClusterId, vmid?: number) => {
			for (const machine of retire((row) => row.source === source && (vmid === undefined || row.vmid === vmid)))
				void drop(machine).catch(() => undefined);
		},
	};
}
