import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import type { Duplex } from "node:stream";
import {
	type AdmitSelf,
	allow,
	awaitWithContext,
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type Host,
	nul,
	obj,
	type PersonId,
	type PiRoamPrincipal,
	type Static,
	str,
	union,
	until,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	bindsServer,
	Connection,
	callerKey,
	callerOfPrincipal,
	Gives,
	placedFolder,
	RemoteExecutionEnv,
	remoteUploadsDir,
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
import type { PortainerAuthConfig } from "./client.ts";
import { type EndpointId, EndpointKind } from "./contract.ts";
import { brokerGrant } from "./machine-broker.server.ts";
import { CHECK_MS, createExec, inspectExec, inspectTarget, startExec } from "./machine-client.server.ts";
import { ContainerMachine, type ContainerMachineId, MachineDraft } from "./machine-contract.ts";
import { fullId, PI_ENV, refused, sameTarget, TargetPin } from "./machine-policy.ts";
import { watchStanding } from "./machine-standing.server.ts";
import { MachineTargets } from "./machine-targets.ts";
import { asTransport, DockerUpgradeGatewayError, dockerChannel } from "./machine-wire.server.ts";
import { portainerPlugin } from "./plugin.ts";

const START_MS = 12000;
const REVIEW_MS = 2 * 60_000;
const LEASE_MS = 30 * 60_000;
const ON = allow({});
const OFF = deny("Portainer container Machine access denied");
const RESTRICT = () => refused("live Machine or source authority is missing");
const DRIFT = () => refused("the reviewed container or its source connection changed");

const EnrolmentSchema = obj({ workspace: str<WorkspaceId>(), sourceParent: str<WorkspaceId>(), pin: TargetPin });
const Standing = portainerPlugin.local("machine-standing", {
	version: 1,
	params: {
		workspace: str<WorkspaceId>(),
		machine: str<ContainerMachineId>(),
		sourceParent: str<WorkspaceId>(),
		source: str<EndpointId>(),
	},
	members: { ok: bool() },
});
const Enrolment = portainerPlugin.thingValue(ContainerMachine, "target", {
	version: 1,
	schema: union([EnrolmentSchema, nul()]),
	empty: null,
});

type SourceAccess = <T>(
	source: EndpointId,
	ctx: Ctx<PiRoamPrincipal>,
	context: Context,
	run: (auth: PortainerAuthConfig, revision: string, signal: AbortSignal) => Promise<T>,
	publish?: (result: T) => Promise<void>,
) => Promise<T>;

type Grant = { machine: ContainerMachineId; source: EndpointId; stop: AbortController };

function liveWork(self: AdmitSelf, workspace: WorkspaceId, machine: ContainerMachineId, principal: PiRoamPrincipal) {
	if (principal.kind !== "worker") return constant(false);
	const caller = callerOfPrincipal(principal);
	const gives = self.get(Gives, { workspace, callerKey: callerKey(principal) });
	return self.derive([gives.state, gives.answers], ([state, answers]) => {
		const answer = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
		return (
			state.kind === "live" &&
			answer?.kind === ContainerMachine.name &&
			answer.version === ContainerMachine.contract.version &&
			machineAvailable(caller, answer)
		);
	});
}

/** An enrolment is immutable and revocable by removal; a source edit never retargets it. */
export function serveContainerMachines(host: FacetHost<PiRoamPrincipal>, withSource: SourceAccess) {
	const active = new Set<Grant>();
	const reviews = new Map<
		string,
		{ person: PersonId; workspace: WorkspaceId; sourceParent: WorkspaceId; pin: TargetPin; expires: number }
	>();
	const starts: number[] = [];
	let stopped = false;
	let reviewing = 0;
	let runtimeOwner: (() => Pick<Host<PiRoamPrincipal>, "root">) | undefined;
	const owner = () => {
		if (stopped || !runtimeOwner) throw RESTRICT();
		return runtimeOwner();
	};

	async function drop(machine: ContainerMachineId) {
		try {
			await owner().root((ctx) => reconnectMachine(machine, ctx), BACKGROUND_CONTEXT);
		} catch {
			// The keeper may already be ending during a plugin reload. Its host still closes below.
		}
	}

	function spend() {
		const now = performance.now();
		while (starts.length && now - starts[0]! > 30000) starts.shift();
		if (stopped || starts.length >= 32) throw refused("too many recent Machine admissions");
		starts.push(now);
	}
	function retire(predicate: (entry: Grant) => boolean) {
		for (const entry of active) if (predicate(entry)) entry.stop.abort(DRIFT());
	}
	function reserve(machine: ContainerMachineId, pin: TargetPin, parent?: AbortSignal) {
		parent?.throwIfAborted();
		if (stopped || active.size >= 16 || [...active].filter((x) => x.machine === machine).length >= 4)
			throw refused("too many open container Machine channels");
		spend();
		const stop = new AbortController();
		const entry = { machine, source: pin.selection.source, stop };
		active.add(entry);
		const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(LEASE_MS), ...(parent ? [parent] : [])]);
		return {
			signal,
			stop,
			release: () => {
				stop.abort();
				active.delete(entry);
			},
		};
	}
	function cleanupReviews() {
		for (const [handle, review] of reviews) if (review.expires <= performance.now()) reviews.delete(handle);
	}

	async function reviewAuthority(
		person: PersonId,
		workspace: WorkspaceId,
		source: EndpointId,
		ctx: Ctx<PiRoamPrincipal>,
		context: Context,
	) {
		context.abortSignal?.throwIfAborted();
		const things = await awaitWithContext(ctx.get(Things, {}), context);
		const key = callerKey({ kind: "person", person, name: "" });
		const [from, to] = await Promise.all([
			things.answerOf({ workspace, thing: source, callerKey: key }, context),
			things.answerOf({ workspace, thing: workspace, callerKey: key }, context),
		]);
		if (
			from?.kind !== EndpointKind.name ||
			from.version !== EndpointKind.contract.version ||
			!from.ticks.includes("edit") ||
			!to?.makes?.includes(ContainerMachine.name)
		)
			throw RESTRICT();
		context.abortSignal?.throwIfAborted();
	}

	async function sourceAvailable(
		workspace: WorkspaceId,
		source: EndpointId,
		ctx: Ctx<PiRoamPrincipal>,
		context: Context = ctx,
	) {
		const things = await awaitWithContext(ctx.get(Things, {}), context);
		const key = callerKey({ kind: "server" });
		const [answer, here] = await Promise.all([
			things.answerOf({ workspace, thing: source, callerKey: key }, context),
			things.answerOf({ workspace, thing: workspace, callerKey: key }, context),
		]);
		if (answer?.kind !== EndpointKind.name || answer.version !== EndpointKind.contract.version) throw RESTRICT();
		const parent = answer.depth === 0 ? workspace : here?.above?.[answer.depth - 1];
		if (!parent) throw RESTRICT();
		const blocks = await awaitWithContext(ctx.get(ThingBlocks, { thing: source, kind: EndpointKind.name }), context);
		const { block } = await until(blocks.judged, () => true, context);
		if (block !== null && bindsServer(block)) throw RESTRICT();
		context.abortSignal?.throwIfAborted();
		return parent;
	}

	async function verify(pin: TargetPin, auth: PortainerAuthConfig, revision: string, signal: AbortSignal) {
		if (revision !== pin.revision) throw DRIFT();
		if (!sameTarget(pin, await inspectTarget(auth, revision, pin.selection, signal))) throw DRIFT();
	}

	const load = (machine: ContainerMachineId, context: Context) =>
		owner().root(async (ctx) => {
			const store = await ctx.get(Enrolment["~owner"].Store, {});
			const entry = (await store.values.get(machine, ctx))?.value as
				| Static<typeof EnrolmentSchema>
				| null
				| undefined;
			if (!entry) throw RESTRICT();
			const things = await ctx.get(Things, {});
			const answer = await things.answerOf(
				{ workspace: entry.workspace, thing: machine, callerKey: callerKey({ kind: "server" }) },
				ctx,
			);
			if (
				answer?.kind !== ContainerMachine.name ||
				answer.version !== ContainerMachine.contract.version ||
				answer.depth !== 0
			)
				throw RESTRICT();
			const blocks = await ctx.get(ThingBlocks, { thing: machine, kind: ContainerMachine.name });
			const { block } = await until(blocks.judged, () => true, ctx);
			if (block !== null && bindsServer(block)) throw RESTRICT();
			return entry;
		}, context);

	const connect = async (
		machine: ContainerMachineId,
		entry: Awaited<ReturnType<typeof load>>,
		token: string,
		life: AbortSignal,
		allowed: () => boolean,
	) => {
		const standing = new AbortController();
		const streamLife = AbortSignal.any([life, standing.signal]);
		const scope = AbortSignal.any([streamLife, AbortSignal.timeout(START_MS)]);
		const check = () => {
			scope.throwIfAborted();
			streamLife.throwIfAborted();
			if (!allowed()) throw RESTRICT();
		};
		const first = Promise.withResolvers<void>();
		scope.throwIfAborted();
		void first.promise.catch(() => undefined);
		void owner()
			.root(
				async (ctx) => {
					const place = await ctx.get(Standing, {
						workspace: entry.workspace,
						machine,
						sourceParent: entry.sourceParent,
						source: entry.pin.selection.source,
					});
					await watchStanding(place.ok, ctx, first.resolve, () => standing.abort(DRIFT()));
				},
				withAbortSignal(streamLife, BACKGROUND_CONTEXT),
			)
			.then(
				() => {
					standing.abort(DRIFT());
					first.reject(DRIFT());
				},
				() => {
					standing.abort(DRIFT());
					first.reject(DRIFT());
				},
			);

		let socket: Duplex | undefined;
		try {
			await awaitWithContext(first.promise, withAbortSignal(scope, BACKGROUND_CONTEXT));
			await owner().root(
				async (ctx) => {
					const { workspace, sourceParent, pin } = entry;
					const source = pin.selection.source;
					if ((await sourceAvailable(workspace, source, ctx)) !== sourceParent) throw DRIFT();
					await withSource(source, ctx, ctx, async (auth, revision, signal) => {
						const admitted = {
							...auth,
							dispatch: <T>(go: () => Promise<T>) =>
								auth.dispatch!(() => {
									check();
									return go();
								}),
						};
						await verify(pin, admitted, revision, signal);
						const exec = await createExec(admitted, pin, token, signal);
						await inspectExec(admitted, pin, exec, token, signal);
						// Close the interval between create and start as far as the two HTTP operations allow.
						await verify(pin, admitted, revision, signal);
						socket = await startExec(admitted, pin, exec, signal);
						check();
					});
				},
				withAbortSignal(scope, BACKGROUND_CONTEXT),
			);
			check();
			if (!socket || socket.destroyed) throw RESTRICT();
			const channel = dockerChannel(socket, streamLife);
			let timer: ReturnType<typeof setTimeout>;
			const tick = async () => {
				const guard = AbortSignal.any([life, AbortSignal.timeout(CHECK_MS)]);
				try {
					if (
						!allowed() ||
						!sameTarget((await load(machine, withAbortSignal(guard, BACKGROUND_CONTEXT))).pin, entry.pin)
					)
						throw DRIFT();
					await owner().root(
						async (ctx) => {
							if (
								(await sourceAvailable(entry.workspace, entry.pin.selection.source, ctx)) !== entry.sourceParent
							)
								throw DRIFT();
							await withSource(entry.pin.selection.source, ctx, ctx, (auth, revision, signal) =>
								verify(entry.pin, auth, revision, signal),
							);
						},
						withAbortSignal(guard, BACKGROUND_CONTEXT),
					);
					if (!life.aborted && !channel.socket.destroyed) schedule();
				} catch {
					if (!life.aborted && !channel.socket.destroyed) {
						retire((grant) => grant.machine === machine);
						void drop(machine as ContainerMachineId);
					}
					channel.stop();
				}
			};
			const schedule = () => {
				timer = setTimeout(() => {
					void tick();
				}, 5000);
				timer.unref();
			};
			schedule();
			void channel.closed.then(() => {
				clearTimeout(timer);
				standing.abort();
			});
			return channel;
		} catch (error) {
			standing.abort();
			socket?.destroy();
			if (error instanceof DockerUpgradeGatewayError) throw error;
			throw refused("the reviewed container could not be reached");
		}
	};

	// The runtime root owns references, while the saved endpoint guard owns dispatch.
	contribute(host, portainerPlugin.id("container-machines"), (part) => {
		const runtime = part.registry(ServerRuntime);
		runtimeOwner = () => runtime.value.host;
		part.open(
			async () => null,
			() => {
				stopped = true;
				reviews.clear();
				retire(() => true);
			},
		);
		part.contribute(MachineHosts, {
			kind: ContainerMachine.name,
			async connect(machine, context) {
				const setup = AbortSignal.timeout(START_MS + 3000);
				const start = withAbortSignal(setup, context);
				const id = machine as ContainerMachineId;
				const entry = await load(id, start);
				const grant = reserve(id, entry.pin, context.abortSignal);
				let used = false;
				let upgradeRefused: DockerUpgradeGatewayError | undefined;
				const connection = new Connection({
					transport: async (token, events, signal) => {
						if (used) throw RESTRICT(); // A retired host never starts a fresh daemon behind an old handle.
						used = true;
						const channel = await connect(
							id,
							entry,
							token,
							AbortSignal.any([grant.signal, signal]),
							() => !grant.signal.aborted,
						).catch((error: unknown) => {
							if (error instanceof DockerUpgradeGatewayError) upgradeRefused = error;
							throw error;
						});
						void channel.closed.then(grant.release);
						return asTransport(channel, events);
					},
				});
				const close = () => {
					grant.release();
					void connection.close().catch(() => undefined);
				};
				let ready = false;
				const onAbort = addAbortListener(grant.signal, () => {
					close();
					if (ready) void drop(machine as ContainerMachineId);
				});
				try {
					const info = await connection.info(start.abortSignal);
					if (info.os !== "linux" || info.exe !== PI_ENV) throw RESTRICT();
					const env = new RemoteExecutionEnv({ connection, id: `rcarmo.portainer:${machine}`, cwd: "/" });
					const home = await placedFolder(env, info.home, start);
					if (!home.ok || grant.signal.aborted) throw RESTRICT();
					ready = true;
					return {
						host: {
							env,
							home: home.value,
							hidden: [],
							platform: "posix",
							uploads: remoteUploadsDir(info),
							fetch: async () => {
								throw refused("remote HTTP is not supported");
							},
						},
						close: () => {
							ready = false;
							onAbort[Symbol.dispose]();
							close();
						},
					};
				} catch {
					onAbort[Symbol.dispose]();
					close();
					throw upgradeRefused ?? refused("the prepared pi-env did not become ready");
				}
			},
		});
	});

	host.serve(Standing, ({ workspace, machine, sourceParent, source }, self) => {
		const key = callerKey({ kind: "server" });
		const enrolled = self.get(Gives, { workspace, callerKey: key });
		const saved = self.get(Gives, { workspace: sourceParent, callerKey: key });
		const machineBlock = self.get(ThingBlocks, { thing: machine, kind: ContainerMachine.name });
		const sourceBlock = self.get(ThingBlocks, { thing: source, kind: EndpointKind.name });
		return {
			ok: self.derive(
				[enrolled.state, enrolled.answers, saved.state, saved.answers, machineBlock.judged, sourceBlock.judged],
				([a, answers, b, sources, machineJudgement, sourceJudgement]) => {
					const target = Object.hasOwn(answers, machine) ? answers[machine] : undefined;
					const effective = Object.hasOwn(answers, source) ? answers[source] : undefined;
					const origin = Object.hasOwn(sources, source) ? sources[source] : undefined;
					return (
						a.kind === "live" &&
						b.kind === "live" &&
						target?.kind === ContainerMachine.name &&
						target.version === ContainerMachine.contract.version &&
						target.depth === 0 &&
						effective?.kind === EndpointKind.name &&
						effective.version === EndpointKind.contract.version &&
						origin?.kind === EndpointKind.name &&
						origin.version === EndpointKind.contract.version &&
						origin.depth === 0 &&
						(machineJudgement.block === null || !bindsServer(machineJudgement.block)) &&
						(sourceJudgement.block === null || !bindsServer(sourceJudgement.block))
					);
				},
			),
		};
	});

	host.serve(
		MachineTargets,
		({ workspace, machine }, principal, _admitted, self) => {
			const work = liveWork(self, workspace, machine, principal);
			const life = new AbortController();
			let used = false;
			self.onLive(async (ctx) => {
				await until(work, (value) => !value, ctx).catch(() => undefined);
				life.abort();
			});
			const allowed = () => work.value && !life.signal.aborted && !stopped;
			return {
				check: async () => allowed(),
				open: async (token, ctx) => {
					if (used || !allowed() || process.platform !== "linux") throw RESTRICT();
					used = true;
					const entry = await load(machine, withAbortSignal(AbortSignal.timeout(CHECK_MS), ctx));
					if (!allowed()) throw RESTRICT();
					const grant = reserve(machine, entry.pin, life.signal);
					try {
						const opened = await brokerGrant(token, grant.signal, (signal) =>
							connect(machine, entry, token, signal, allowed),
						);
						void opened.closed.then(grant.release);
						ctx.abortSignal?.throwIfAborted();
						if (!allowed()) throw RESTRICT();
						return opened.path;
					} catch (error) {
						grant.release();
						throw error;
					}
				},
			};
		},
		{
			admit: ({ workspace, machine }, principal, self) =>
				self.derive([liveWork(self, workspace, machine, principal)], ([work]) => (work ? ON : OFF)),
		},
	);

	host.serve(
		MachineDraft,
		({ workspace }, principal) => ({
			review: async (selection, ctx) => {
				if (principal.kind !== "person" || selection.verifiedHttp1 !== true || reviewing >= 4) throw RESTRICT();
				fullId(selection.container);
				spend();
				reviewing++;
				try {
					const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
					await reviewAuthority(principal.person, workspace, selection.source, ctx, bounded);
					const sourceParent = await sourceAvailable(workspace, selection.source, ctx, bounded);
					const pin = await withSource(selection.source, ctx, bounded, (auth, revision, signal) =>
						inspectTarget(auth, revision, selection, signal),
					);
					await reviewAuthority(principal.person, workspace, selection.source, ctx, bounded);
					cleanupReviews();
					if (stopped || reviews.size >= 32) throw RESTRICT();
					const review = randomBytes(16).toString("hex");
					reviews.set(review, {
						person: principal.person,
						workspace,
						sourceParent,
						pin,
						expires: performance.now() + REVIEW_MS,
					});
					return {
						review,
						instance: pin.instance,
						engine: pin.engine,
						workload: pin.workload,
						image: pin.image,
						user: pin.user,
					};
				} finally {
					reviewing--;
				}
			},
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);

	thingServer(host, ContainerMachine, {
		policy: { restrict: {} },
		values: [Enrolment],
		making: async ({ input, by, workspace, thing }, ctx) => {
			cleanupReviews();
			const pending = reviews.get(input.review);
			if (stopped || by.kind !== "person" || pending?.person !== by.person || pending.workspace !== workspace)
				throw RESTRICT();
			reviews.delete(input.review);
			const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
			const source = pending.pin.selection.source;
			await reviewAuthority(by.person, workspace, source, ctx, bounded);
			if ((await sourceAvailable(workspace, source, ctx, bounded)) !== pending.sourceParent) throw DRIFT();
			await withSource(
				source,
				ctx,
				bounded,
				(auth, revision, signal) => verify(pending.pin, auth, revision, signal),
				async () => {
					await reviewAuthority(by.person, workspace, source, ctx, bounded);
					if ((await sourceAvailable(workspace, source, ctx, bounded)) !== pending.sourceParent) throw DRIFT();
					bounded.abortSignal?.throwIfAborted();
					await Enrolment.start(thing, { workspace, sourceParent: pending.sourceParent, pin: pending.pin }, ctx);
				},
			);
		},
		implement: ({ thing, self }) => ({ status: machineStatus(self, thing) }),
		deleted: async (thing, ctx) => {
			retire((entry) => entry.machine === thing);
			await machineGone(thing, ctx);
		},
	});

	return { invalidateSource: (source: EndpointId) => retire((entry) => entry.source === source) };
}
