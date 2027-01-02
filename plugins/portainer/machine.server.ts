import { randomBytes, randomUUID } from "node:crypto";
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
	type KeyedHandle,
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
import {
	ContainerMachine,
	type ContainerMachineId,
	MachineDiscovery,
	MachineDraft,
	SandboxBootstrap,
	SandboxDraft,
	type SandboxHost,
	STOCK_BOOTSTRAP,
	type StockSetupPhase,
} from "./machine-contract.ts";
import {
	legacyAccessHeld,
	MachineHistory,
	type MachineMetadata,
	MachineMetadataValue,
	MachineSetup,
	type MachineSetupEntry,
} from "./machine-data.server.ts";
import {
	bindMachineHost,
	listMachineHosts,
	listMachineTargets,
	machineDiscoveryPin,
} from "./machine-discovery.server.ts";
import { type ContainerProfile, fullId, PI_ENV, refused, sameTarget, TargetPin } from "./machine-policy.ts";
import { type MachineSourceAccess, serveMachineRemoval } from "./machine-removal.server.ts";
import type { MachineSourceProblem } from "./machine-source.ts";
import { watchStanding } from "./machine-standing.server.ts";
import { MachineTargets } from "./machine-targets.ts";
import { asTransport, DockerUpgradeGatewayError, dockerChannel } from "./machine-wire.server.ts";
import { portainerPlugin } from "./plugin.ts";
import {
	createSandbox,
	inspectUnstartedStock,
	preflightSandbox,
	probePiEnv,
	rollbackCreatedMachine,
	SandboxCreateRejected,
	sameSandboxHost,
	startSandbox,
	verifySandboxHost,
} from "./sandbox-client.server.ts";
import { installStockDaemon } from "./sandbox-console.server.ts";
import { inspectBeforeMachineWrite } from "./sandbox-dispatch.server.ts";
import {
	formatBytes,
	legacySandboxProfile,
	planSandbox,
	SANDBOX_PRESETS,
	type SandboxPlan,
	sandboxCompose,
	sandboxOwnerHash,
} from "./sandbox-policy.ts";
import {
	dockerArchitecture,
	inspectStockHost,
	pullStockImage,
	STOCK_SETUP_MS,
	type StockHost,
	sameStockHost,
} from "./sandbox-pull.server.ts";
import { resolveStockImage, type StockTemplate } from "./sandbox-registry.server.ts";
import { downloadStockDaemon } from "./sandbox-release.server.ts";
import { stockTemplate } from "./sandbox-templates.ts";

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
export function serveContainerMachines(
	host: FacetHost<PiRoamPrincipal>,
	withSource: MachineSourceAccess,
	sourceProblems: (source: EndpointId, ctx: Ctx<PiRoamPrincipal>, context: Context) => Promise<MachineSourceProblem[]>,
) {
	const active = new Set<Grant>();
	type Review =
		| {
				kind: "enrol";
				person: PersonId;
				workspace: WorkspaceId;
				sourceParent: WorkspaceId;
				pin: TargetPin;
				expires: number;
		  }
		| {
				kind: "sandbox";
				person: PersonId;
				workspace: WorkspaceId;
				sourceParent: WorkspaceId;
				source: EndpointId;
				revision: string;
				plan: SandboxPlan;
				imageId: string;
				host: SandboxHost;
				expires: number;
		  }
		| {
				kind: "stock";
				form: string;
				sequence: number;
				person: PersonId;
				workspace: WorkspaceId;
				sourceParent: WorkspaceId;
				source: EndpointId;
				revision: string;
				plan: SandboxPlan;
				stock: StockTemplate;
				host: StockHost;
				expires: number;
		  };
	const inFlight = new Map<
		string,
		{
			person: PersonId;
			workspace: WorkspaceId;
			engine: string;
			phase: Static<typeof StockSetupPhase>;
		}
	>();
	const reviews = new Map<string, Review>();
	let setupJournal: KeyedHandle<{ entry: MachineSetupEntry | null }> | undefined;
	const legacyHolds = Promise.withResolvers<{ at: number; held: ReadonlySet<string> }>();
	void legacyHolds.promise.catch(() => undefined);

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

	async function verify(
		pin: TargetPin,
		auth: PortainerAuthConfig,
		revision: string,
		signal: AbortSignal,
		profile?: ContainerProfile,
	) {
		if (revision !== pin.revision) throw DRIFT();
		if (!sameTarget(pin, await inspectTarget(auth, revision, pin.selection, signal, profile))) throw DRIFT();
	}

	const load = (machine: ContainerMachineId, context: Context) =>
		owner().root(async (ctx) => {
			const store = await ctx.get(Enrolment["~owner"].Store, {});
			const entry = (await store.values.get(machine, ctx))?.value as
				| Static<typeof EnrolmentSchema>
				| null
				| undefined;
			if (!entry) throw RESTRICT();
			const metadataStore = await ctx.get(MachineMetadataValue["~owner"].Store, {});
			const metadata = (await metadataStore.values.get(machine, ctx))?.value as MachineMetadata | undefined;
			const { at, held } = await awaitWithContext(legacyHolds.promise, context);
			if (held.has(machine) || (metadata && "legacy" in metadata && legacyAccessHeld(metadata.legacy, at))) {
				retire((grant) => grant.machine === machine);
				throw refused(
					"access was already held before this update; the container needs a new person-approved review",
				);
			}
			const profile =
				metadata && ("legacy" in metadata ? legacySandboxProfile(metadata.legacy) : metadata.creation.profile);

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
			return { ...entry, profile: profile ?? undefined };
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
						await verify(pin, admitted, revision, signal, entry.profile);
						const exec = await createExec(admitted, pin, token, signal);
						await inspectExec(admitted, pin, exec, token, signal);
						// Close the interval between create and start as far as the two HTTP operations allow.
						await verify(pin, admitted, revision, signal, entry.profile);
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
								verify(entry.pin, auth, revision, signal, entry.profile),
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
		const history = part.document(MachineHistory);
		setupJournal = part.document(MachineSetup);
		const activatedAt = Date.now();
		part.onLive(async (context) => {
			try {
				// Checkpoint v3 once. Keep every historical row and audit entry untouched.
				// Older code must refuse this archive on a cold start, before it can sweep.
				const at =
					history.value.cutoverAt ??
					(await history.change((draft) => {
						draft.cutoverAt ??= activatedAt;
						return draft.cutoverAt;
					}, context));
				const held = new Set(
					history.value.records.filter((row) => legacyAccessHeld(row, at)).map((row) => row.machine),
				);
				legacyHolds.resolve({ at, held });
			} catch (error) {
				legacyHolds.reject(error);
				throw error;
			}
		});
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

	async function discover<T>(
		principal: PiRoamPrincipal,
		workspace: WorkspaceId,
		source: EndpointId,
		ctx: Ctx<PiRoamPrincipal>,
		run: (auth: PortainerAuthConfig, revision: string, signal: AbortSignal) => Promise<T>,
	) {
		if (principal.kind !== "person" || reviewing >= 4) throw RESTRICT();
		const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
		await reviewAuthority(principal.person, workspace, source, ctx, bounded);
		if (reviewing >= 4) throw RESTRICT();
		spend();
		reviewing++;
		try {
			const parent = await sourceAvailable(workspace, source, ctx, bounded);
			return await withSource(source, ctx, bounded, run, async () => {
				await reviewAuthority(principal.person, workspace, source, ctx, bounded);
				if ((await sourceAvailable(workspace, source, ctx, bounded)) !== parent) throw DRIFT();
			});
		} finally {
			reviewing--;
		}
	}

	host.serve(
		MachineDiscovery,
		({ workspace }, principal) => ({
			eligibility: async ({ source }, ctx) => {
				if (principal.kind !== "person") throw RESTRICT();
				const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
				await reviewAuthority(principal.person, workspace, source, ctx, bounded);
				const parent = await sourceAvailable(workspace, source, ctx, bounded);
				const problems = await sourceProblems(source, ctx, bounded);
				await reviewAuthority(principal.person, workspace, source, ctx, bounded);
				if ((await sourceAvailable(workspace, source, ctx, bounded)) !== parent) throw DRIFT();
				return { problems };
			},
			hosts: ({ source }, ctx) =>
				discover(principal, workspace, source, ctx, (auth, revision, signal) =>
					listMachineHosts(auth, revision, signal),
				),
			bind: ({ source, environment, choice }, ctx) =>
				discover(principal, workspace, source, ctx, (auth, revision, signal) =>
					bindMachineHost(auth, revision, environment, choice, signal),
				),
			targets: ({ source, environment, mode, choice, enginePin }, ctx) =>
				discover(principal, workspace, source, ctx, (auth, revision, signal) =>
					listMachineTargets(auth, revision, environment, mode, choice, enginePin, signal),
				),
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);

	host.serve(
		MachineDraft,
		({ workspace }, principal) => ({
			review: async ({ discovery, ...selection }, ctx) => {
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
					if (
						discovery !== undefined &&
						discovery !== machineDiscoveryPin(pin, pin.revision, selection.environment)
					)
						throw DRIFT();
					cleanupReviews();
					if (stopped || reviews.size >= 32) throw RESTRICT();
					const review = randomBytes(16).toString("hex");
					reviews.set(review, {
						kind: "enrol",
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

	// Stock plans hold only the selected source and options. Registry resolution, pulls, the
	// npm fetch and console writes exist only in the native Thing making hook below.
	host.serve(
		SandboxBootstrap,
		({ workspace }, principal) => ({
			plan: async ({ form, sequence, request }, ctx) => {
				const stock = stockTemplate(request.image);
				if (
					principal.kind !== "person" ||
					!stock ||
					!request.discovery ||
					request.verifiedHttp1 !== true ||
					request.docker
				)
					throw refused(
						"stock setup requires a recognised Docker Hub template, a verified guided host and no privileged Docker",
					);
				const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
				const plan = planSandbox(request, {
					bootstrap: STOCK_BOOTSTRAP,
					workload: randomUUID(),
					ownerHash: sandboxOwnerHash(request.source, workspace),
				});
				const person = principal.person;
				const source = request.source;
				await reviewAuthority(person, workspace, source, ctx, bounded);
				const sourceParent = await sourceAvailable(workspace, source, ctx, bounded);
				const selected = await discover(principal, workspace, source, ctx, async (auth, revision, signal) => {
					const host = await inspectStockHost(auth, request.environment, signal);
					if (request.discovery !== machineDiscoveryPin(host, revision, request.environment)) throw DRIFT();
					return { host, revision };
				});
				if ((await sourceAvailable(workspace, source, ctx, bounded)) !== sourceParent) throw DRIFT();
				cleanupReviews();
				// One unconsumed receipt per person's form. An earlier reply may arrive later;
				// it must not supersede that form's newer plan, or any plan from another tab.
				const previous = [...reviews].find(
					([, draft]) =>
						draft.kind === "stock" &&
						draft.person === person &&
						draft.workspace === workspace &&
						draft.form === form,
				);
				if (stopped || (reviews.size >= 32 && !previous)) throw RESTRICT();
				if (previous) {
					if (previous[1].kind !== "stock" || previous[1].sequence >= sequence) throw DRIFT();
					reviews.delete(previous[0]);
				}
				const review = randomBytes(16).toString("hex");
				reviews.set(review, {
					kind: "stock",
					form,
					sequence,
					person,
					workspace,
					source,
					sourceParent,
					plan,
					stock,
					...selected,
					expires: performance.now() + REVIEW_MS,
				});
				return { review, warnings: plan.warnings };
			},
			progress: async ({ review }) => {
				const active = inFlight.get(review);
				return {
					phase:
						principal.kind === "person" && active?.person === principal.person && active.workspace === workspace
							? active.phase
							: "waiting",
				};
			},
		}),
		{ admit: (_params, principal) => constant(principal.kind === "person" ? ON : OFF) },
	);

	// Sandbox creation is people-only: no agent tool exists, and the draft admits no worker.
	host.serve(
		SandboxDraft,
		({ workspace }, principal) => ({
			review: async (request, ctx) => {
				if (principal.kind !== "person" || request.verifiedHttp1 !== true || reviewing >= 4) throw RESTRICT();
				spend();
				reviewing++;
				try {
					const bounded = withAbortSignal(AbortSignal.timeout(START_MS), ctx);
					await reviewAuthority(principal.person, workspace, request.source, ctx, bounded);
					const sourceParent = await sourceAvailable(workspace, request.source, ctx, bounded);
					const plan = planSandbox(request, {
						workload: randomUUID(),
						ownerHash: sandboxOwnerHash(request.source, workspace),
					});
					let revision = "";
					const preflight = await withSource(request.source, ctx, bounded, (auth, rev, signal) => {
						revision = rev;
						return preflightSandbox(auth, plan, signal);
					});
					await reviewAuthority(principal.person, workspace, request.source, ctx, bounded);
					if (!preflight.problems.length) {
						if (
							request.discovery !== undefined &&
							(request.discovery !== machineDiscoveryPin(preflight, revision, request.environment) ||
								request.image !== preflight.imageId)
						)
							throw DRIFT();
					}
					const limits = SANDBOX_PRESETS[request.preset];
					const summary =
						`${request.preset}: ${limits.cpus} CPU · ${formatBytes(limits.memory)} RAM (swap capped at RAM) · ` +
						`${limits.pids} PIDs · ` +
						(request.storage === "tmpfs"
							? `${formatBytes(limits.homeBytes)} tmpfs home on a read-only rootfs`
							: `${formatBytes(limits.diskBytes)} writable-layer cap`) +
						` · network ${request.network}` +
						(request.docker ? " · privileged Docker support. " : ". ") +
						"Limits are verified against the created container. Setup fails if they do not match.";
					const compose = sandboxCompose(plan, preflight.imageId || request.image);
					if (preflight.problems.length) {
						return {
							review: "",
							instance: preflight.instance,
							engine: preflight.engine,
							image: request.image,
							imageId: preflight.imageId,
							preset: request.preset,
							summary,
							problems: preflight.problems,
							warnings: [...plan.warnings, ...preflight.warnings],
							compose,
						};
					}
					cleanupReviews();
					if (stopped || reviews.size >= 32) throw RESTRICT();
					const review = randomBytes(16).toString("hex");
					reviews.set(review, {
						kind: "sandbox",
						person: principal.person,
						workspace,
						sourceParent,
						source: request.source,
						revision,
						plan,
						imageId: preflight.imageId,
						host: { instance: preflight.instance, engine: preflight.engine, backend: preflight.backend },
						expires: performance.now() + REVIEW_MS,
					});
					return {
						review,
						instance: preflight.instance,
						engine: preflight.engine,
						image: request.image,
						imageId: preflight.imageId,
						preset: request.preset,
						summary,
						problems: [],
						warnings: [...plan.warnings, ...preflight.warnings],
						compose,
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
		values: [Enrolment, MachineMetadataValue],
		making: async ({ input, by, workspace, thing }, ctx) => {
			cleanupReviews();
			const pending = reviews.get(input.review);
			if (stopped || by.kind !== "person" || pending?.person !== by.person || pending.workspace !== workspace)
				throw RESTRICT();
			reviews.delete(input.review);
			// Do not make a container if the historical access cutover could not be committed.
			await awaitWithContext(legacyHolds.promise, withAbortSignal(AbortSignal.timeout(CHECK_MS), ctx));
			if (pending.kind === "enrol") {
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
						await Enrolment.start(
							thing,
							{ workspace, sourceParent: pending.sourceParent, pin: pending.pin },
							ctx,
						);
					},
				);
				return;
			}
			const { source, plan } = pending;
			const stock = pending.kind === "stock" ? pending : undefined;
			const bounded = withAbortSignal(AbortSignal.timeout(stock ? STOCK_SETUP_MS : 90_000), ctx);
			const checkAuthority = async (ms = CHECK_MS) => {
				const live = withAbortSignal(AbortSignal.timeout(ms), bounded);
				await reviewAuthority(by.person, workspace, source, ctx, live);
				if ((await sourceAvailable(workspace, source, ctx, live)) !== pending.sourceParent) throw DRIFT();
				live.abortSignal?.throwIfAborted();
			};
			await checkAuthority();
			const journal = setupJournal;
			if (stopped || !journal) throw RESTRICT();
			const active = [...inFlight.values()];
			if (
				active.length >= 4 ||
				active.some((item) => item.engine === pending.host.engine || item.person === by.person) ||
				active.filter((item) => item.workspace === workspace).length >= 2
			)
				throw refused("Machine setup is busy for this person, workspace, or Docker Engine; wait and try again");
			const progress = {
				person: by.person,
				workspace,
				engine: pending.host.engine,
				phase: "waiting" as Static<typeof StockSetupPhase>,
			};
			inFlight.set(input.review, progress);
			const phase = (next: Static<typeof StockSetupPhase>) => {
				progress.phase = next;
			};
			let imageId = pending.kind === "sandbox" ? pending.imageId : "";
			let manifestDigest: string | undefined;
			const environment = plan.request.environment;
			const host = { instance: pending.host.instance, engine: pending.host.engine, backend: pending.host.backend };
			const identity = { host, workload: plan.workload, ownerHash: plan.ownerHash };
			const intent = {
				workspace,
				source,
				environment,
				...identity,
				image: plan.request.image,
				requestedAt: Date.now(),
			};
			let journaled = false;
			let createAttempted = false;
			let createdId = "";
			const noteSetup = (phase: MachineSetupEntry["phase"], context: Context) =>
				journal.change(
					thing,
					(draft) => {
						draft.entry = { ...intent, ...(createdId ? { container: createdId } : {}), phase };
					},
					context,
				);
			try {
				await noteSetup("preparing", bounded);
				journaled = true;
				await withSource(
					source,
					ctx,
					bounded,
					async (auth, revision, signal) => {
						if (revision !== pending.revision) throw DRIFT();
						const checkHost = async (target: PortainerAuthConfig) => {
							if (stock) {
								if (!sameStockHost(stock.host, await inspectStockHost(target, environment, signal)))
									throw DRIFT();
							} else await verifySandboxHost(target, environment, pending.host, signal);
						};
						let bootPin: TargetPin | undefined;
						const checkStockTarget = (host: SandboxHost & { architecture: unknown }) => {
							if (
								stock &&
								!sameStockHost(stock.host, { ...host, architecture: dockerArchitecture(host.architecture) })
							)
								throw DRIFT();
						};
						const inspectForWrite = async () => {
							if (bootPin) {
								if (
									!sameTarget(
										bootPin,
										await inspectTarget(
											auth,
											revision,
											bootPin.selection,
											signal,
											plan.profile,
											checkStockTarget,
										),
									)
								)
									throw DRIFT();
							} else await checkHost(auth);
						};
						// Only local authority and receipt checks run in the saved-source queue. Keep
						// their deadline below the live Machine heartbeat's inspection deadline.
						const localApproval = () => checkAuthority(1000);
						const writes = stock ? inspectBeforeMachineWrite(auth, inspectForWrite, localApproval, signal) : auth;
						const requireInspection = stock ? async () => {} : localApproval;

						let stockEnv: readonly string[] | undefined;
						if (stock) {
							await checkHost(auth);
							await checkAuthority();
							phase("resolving");
							const resolved = await resolveStockImage(stock.stock, stock.host.architecture, signal);
							phase("pulling");
							const base = await pullStockImage(
								writes,
								environment,
								stock.host,
								stock.stock,
								resolved,
								signal,
								async () => {
									if (stock.expires <= performance.now())
										throw refused("the stock setup plan expired before pulling; select Make again");
								},
							);
							imageId = base.imageId;
							stockEnv = base.unsetEnvironment;
							manifestDigest = resolved.manifestDigest;
						}
						const preflight = await preflightSandbox(auth, plan, signal, stock ? imageId : undefined);
						if (preflight.problems.length || preflight.imageId !== imageId)
							throw refused(preflight.problems[0] ?? "the reviewed image changed before the sandbox was made");
						if (!sameSandboxHost(preflight, pending.host)) throw DRIFT();
						await checkHost(auth);
						phase("creating");
						await noteSetup("sending-create", bounded);
						createdId = await createSandbox(writes, plan, imageId, signal, stockEnv, async () => {
							if (!stock) await localApproval();
							createAttempted = true;
						});
						// Record Docker's immutable ID before any start or exec, even if the request was cancelled.
						await noteSetup("created", withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT));
						const startAccess = stock
							? inspectBeforeMachineWrite(
									auth,
									async () => {
										await checkHost(auth);
										await inspectUnstartedStock(auth, plan, imageId, createdId, signal);
									},
									localApproval,
									signal,
								)
							: auth;
						const started = await startSandbox(
							startAccess,
							plan,
							pending.host,
							imageId,
							createdId,
							signal,
							requireInspection,
						);

						const selection = { source, environment, container: createdId, verifiedHttp1: true as const };
						if (stock) {
							bootPin = { selection, revision, ...host, ...started };
							await checkAuthority();
							await checkHost(auth);
							phase("downloading");
							const binary = await downloadStockDaemon(stock.host.architecture, signal);
							phase("installing");
							await installStockDaemon(
								writes,
								environment,
								createdId,
								plan.request.user,
								binary,
								signal,
								requireInspection,
								async () => {
									await inspectForWrite();
									await checkAuthority();
								},
							);
						}
						phase("verifying");
						await probePiEnv(writes, environment, createdId, plan.request.user, signal, requireInspection);
						const pin = await inspectTarget(
							auth,
							revision,
							selection,
							signal,
							plan.profile,
							stock ? checkStockTarget : undefined,
						);
						if (bootPin && !sameTarget(bootPin, pin)) throw DRIFT();
						if (
							!sameSandboxHost(pin, pending.host) ||
							pin.workload !== plan.workload ||
							pin.image !== imageId ||
							pin.user !== plan.request.user
						)
							throw DRIFT();
						return pin;
					},
					async (pin) => {
						await checkAuthority();
						phase("enrolling");
						await Enrolment.start(thing, { workspace, sourceParent: pending.sourceParent, pin }, ctx);
						await MachineMetadataValue.start(
							thing,
							{
								creation: {
									createdAt: Date.parse(pin.created),
									createdBy: by.person,
									image: plan.request.image,
									imageId,
									...(manifestDigest ? { manifestDigest } : {}),
									preset: plan.request.preset,
									network: plan.request.network,
									storage: plan.request.storage,
									user: plan.request.user,
									...(stock ? { bootstrap: STOCK_BOOTSTRAP } : {}),
									profile: plan.profile,
								},
							},
							ctx,
						);
					},
				);
				await noteSetup("awaiting-commit", bounded);
			} catch (error) {
				if (!journaled) throw error;
				phase("cleanup");
				const settlement = withAbortSignal(AbortSignal.timeout(60_000), BACKGROUND_CONTEXT);
				if (!createAttempted || error instanceof SandboxCreateRejected) {
					await journal.retire(thing, settlement).catch(() => undefined);
					throw error;
				}
				// Only reachable from a throw before making returns. No rollback from made,
				// deleted, startup, a journal record or a missing Thing.
				let rolledBack = false;
				try {
					await noteSetup("needs-inspection", settlement);
					if (createdId && !stopped) {
						await owner().root(
							(ctx) =>
								withSource(source, ctx, settlement, (auth, revision, signal) => {
									if (revision !== pending.revision) throw DRIFT();
									return rollbackCreatedMachine(
										auth,
										environment,
										{ ...identity, container: createdId },
										signal,
									);
								}),
							settlement,
						);
						await journal.retire(thing, settlement);
						rolledBack = true;
					}
				} catch {
					// Missing ID, uncertain outcome, drift or failed rollback: leave it for a person.
				}
				if (rolledBack) throw error;
				throw refused(
					"Machine setup failed and the outcome could not be confirmed. Inspect the reviewed Docker host in Portainer before retrying.",
				);
			} finally {
				inFlight.delete(input.review);
			}
		},
		made: async ({ thing }, ctx) => {
			const journal = setupJournal;
			if (!journal) throw RESTRICT();
			// made proves commit even if the Thing was already detached. Never restore its
			// retired Thing values here or use journal entries to delete Docker objects.
			if ((await journal.get(thing, ctx))?.entry?.phase === "awaiting-commit") await journal.retire(thing, ctx);
		},
		implement: ({ thing, self }) => ({ status: machineStatus(self, thing) }),
		deleted: async (thing, ctx) => {
			retire((entry) => entry.machine === thing);
			await machineGone(thing, ctx);
		},
	});

	serveMachineRemoval(host, { owner, load, sourceAvailable, withSource });

	return {
		invalidateSource: (source: EndpointId) => retire((entry) => entry.source === source),
	};
}
