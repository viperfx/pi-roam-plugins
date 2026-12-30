// Server facet for `viperfx.dreamwiki`: owns the owner-scoped `SignalStore`, serves `DreamwikiService` (capture +
// "consolidate now" + confirm-write + status), wires the optional model synthesizer, syncs the owner's synth and
// target-session preferences into the store, delivers the consolidated note to the target session's agent for writing
// to the wiki, and loosely contributes the nightly consolidation job to `rcarmo.scheduler.jobs`.
//
// The wiki write cannot be made by server/root code (the executor wiki tool is an MCP tool, callable only by agent
// principals), so this facet hands the finished note to a target session's agent via `SessionControl.send`; that agent
// writes it with the executor `wiki.*` tools and confirms via `confirmWrite`. Unconfirmed writes are retried each run.

import { join } from "node:path";
import {
	allow,
	BACKGROUND_CONTEXT,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	type Host,
	type KindName,
	type PiRoamPrincipal,
	plugin,
	type SessionId,
	type TableItem,
	uuidv7,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { admitOwner, type InterfaceHolder, ServerRuntime, Things, thingAs } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { type ModelDefinitionSource, ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import {
	DEFAULT_CRON,
	DEFAULT_TIMEZONE,
	DreamwikiService,
	RecallPreference,
	SynthPreference,
	TargetSessionPreference,
} from "./contract.ts";
import { dreamwikiPlugin } from "./plugin.ts";
import { deliverPending, type SendFn } from "./src/delivery.ts";
import { syncRecallConfig, syncSynthConfig, syncTargetSession } from "./src/pref-sync.ts";
import { resolveSessionProjects } from "./src/projects.ts";
import { consolidationDayFor, type ResolveProjectsHook, SignalStore, type SynthesizeHook } from "./store.ts";
import { runSynthesizer } from "./synthesizer.ts";

/**
 * A recurring server job, structurally matching `rcarmo.scheduler`'s `RegisteredServerJob`. Declared locally (not
 * imported) so this plugin has no build-time coupling to the vendored scheduler: contributing to the registry works
 * when scheduler is installed and is simply inert when it is not.
 */
interface RegisteredServerJob {
	readonly id: string;
	readonly title: string;
	readonly cron: string;
	readonly timezone?: string | undefined;
	run(nowMs: number): Promise<void>;
}

const SchedulerJobs = plugin("rcarmo.scheduler").registry<
	readonly RegisteredServerJob[],
	ReadonlyMap<string, TableItem<RegisteredServerJob>>
>("jobs", { version: 1 });

export default defineFacet((host, self) => {
	self.contribute(Preferences, [SynthPreference, TargetSessionPreference, RecallPreference]);

	let store: SignalStore | undefined;
	let activeDataDir: string | undefined;

	let sharedServerHost: Host<PiRoamPrincipal> | undefined;
	let sharedDefinitions: ReadonlyMap<KindName, TableItem<ModelDefinitionSource>> = new Map();
	let sharedHoldProvider: InterfaceHolder<typeof ModelProvider> | undefined;

	// The synthesis hook handed to the store: resolves the owner-chosen provider/model and runs one `pi-ai` call.
	const synthesize: SynthesizeHook = async ({ config, digest, dayIso, signalsCount, projects }) => {
		if (!sharedServerHost || !sharedHoldProvider || config.model === null) {
			return { markdown: null, modelName: null, tokens: 0 };
		}
		return runSynthesizer({
			serverHost: sharedServerHost,
			definitions: () => sharedDefinitions,
			holdModelProvider: sharedHoldProvider,
			choice: config.model,
			prompt: config.prompt,
			dayIso,
			signalsCount,
			digest,
			projects,
		});
	};

	// Resolves each distinct session id of a run to its active Roam project, by walking the live workspace tree as the
	// server (`root`): the nearest containing coding project (`pi.coding.project`) ancestor, else the nearest named
	// ancestor workspace below Pi, else `null` (the `Other` bucket). Called once per run with the day's session ids.
	const resolveProjects: ResolveProjectsHook = async (sessionIds) => {
		if (!sharedServerHost || sessionIds.length === 0) return new Map<string, string | null>();
		return sharedServerHost.root(
			(ctx) =>
				resolveSessionProjects(sessionIds, {
					piRoot: async () => (await ctx.get(Things, {})).pi({}, ctx),
					infoOf: async (workspace) => {
						const ref = await ctx.get(Workspace, { workspace: workspace as WorkspaceId });
						try {
							const info = ref.info.value;
							return info
								? { name: info.name, kind: info.kind as string, parent: (info.parent as string | null) ?? null }
								: null;
						} finally {
							ref.release();
						}
					},
				}),
			BACKGROUND_CONTEXT,
		);
	};

	const ensureStore = (dataDir: string): SignalStore => {
		if (!store || activeDataDir !== dataDir) {
			store?.close();
			activeDataDir = dataDir;
			store = new SignalStore(join(dataDir, "dreamwiki", "signals.sqlite"));
		}
		return store;
	};

	// Delivers an instruction to the target session's agent as this plugin. Runs as the server (`root`).
	const send: SendFn = async ({ session, text, requestId }) => {
		if (!sharedServerHost) throw new Error("viperfx.dreamwiki: server host not ready");
		await sharedServerHost.root(
			async (ctx) =>
				(await ctx.get(SessionControl, { session: session as SessionId })).send(
					{
						text,
						author: { kind: "plugin", plugin: dreamwikiPlugin.name, name: "Memory" },
						requestId,
						whenBusy: "followUp",
					},
					ctx,
				),
			BACKGROUND_CONTEXT,
		);
	};

	// Sends every unconfirmed, under-cap pending note to the target session's agent; records each attempt. Returns the
	// pending ids actually sent (a send that threw is left pending for the next run).
	const flushPending = async (s: SignalStore): Promise<string[]> => {
		const targetSession = s.targetSession();
		if (!targetSession) return [];
		const pending = s.pendingUnwritten();
		if (pending.length === 0) return [];
		const sent = await deliverPending({ send, targetSession, pending });
		const now = Date.now();
		for (const id of sent) s.noteAttempt(id, now);
		return sent;
	};

	// Resolve the provider/synthesis dependencies and open the store once the server runtime is live.
	contribute(host, dreamwikiPlugin.id("synthesizer-deps"), (depSelf) => {
		const runtime = depSelf.registry(ServerRuntime);
		const defs = depSelf.registry(ModelDefinitions);
		const holder = thingAs(depSelf, ModelProvider);
		depSelf.on(defs, ({ value }) => {
			sharedDefinitions = value;
		});
		depSelf.open(
			async () => {
				sharedServerHost = runtime.value.host;
				sharedDefinitions = defs.value;
				sharedHoldProvider = holder;
				ensureStore(runtime.value.dataDir);
				return null;
			},
			async () => {
				store?.close();
				store = undefined;
				activeDataDir = undefined;
			},
		);
	});

	// The nightly consolidation job: at 02:00 America/Toronto, consolidate the America/Toronto day that just ended (so
	// the note name matches the day's `journal-<date>` the Grok bots wrote that evening), enqueue a wiki write when a
	// target session is set, then flush all pending writes (retrying any unconfirmed ones). The 02:00 run falls inside
	// the 00:00–05:00 window, so `consolidationDayFor` resolves it to the previous (just-ended) Toronto day.
	const nightlyJob: RegisteredServerJob = {
		id: "viperfx.dreamwiki.nightly",
		title: "Nightly memory consolidation (Dream Wiki)",
		cron: DEFAULT_CRON,
		timezone: DEFAULT_TIMEZONE,
		run: async (nowMs) => {
			if (!activeDataDir) return;
			const s = ensureStore(activeDataDir);
			const dayIso = consolidationDayFor(nowMs);
			const result = await s.consolidate({
				dayIso,
				nowMs,
				trigger: "scheduled",
				force: false,
				config: s.synthConfig(),
				synthesize,
				resolveProjects,
				deliver: true,
				targetSession: s.targetSession(),
				newPendingId: () => uuidv7(),
			});
			const sent = await flushPending(s);
			console.log(
				`[viperfx.dreamwiki] nightly ${result.day}: ${result.signalsProcessed} signals / ${result.sessionsCovered} ` +
					`sessions, synthesized=${result.synthesized}, delivery=${result.delivery}, deliveredNow=${sent.length}`,
			);
		},
	};
	self.contribute(SchedulerJobs, [nightlyJob]);

	host.serve(
		DreamwikiService,
		(_params, principal, _admitted, svcSelf) => {
			const runtime = svcSelf.registry(ServerRuntime);
			const isPerson = principal?.kind === "person";
			const synthPref = isPerson ? svcSelf.get(MyPreferences, { key: SynthPreference.name }) : undefined;
			const targetPref = isPerson ? svcSelf.get(MyPreferences, { key: TargetSessionPreference.name }) : undefined;
			const recallPref = isPerson ? svcSelf.get(MyPreferences, { key: RecallPreference.name }) : undefined;
			const openStore = () => ensureStore(runtime.value.dataDir);

			// One-way sync: persist the owner's preferences into the store so the (principal-less) nightly job and
			// "consolidate now" can read the current synthesis config and target session.
			if (synthPref) {
				svcSelf.on(synthPref.current, ({ value }) => {
					syncSynthConfig(openStore(), readPreferenceValue(SynthPreference, value));
				});
			}
			if (targetPref) {
				svcSelf.on(targetPref.current, ({ value }) => {
					syncTargetSession(openStore(), readPreferenceValue(TargetSessionPreference, value));
				});
			}
			if (recallPref) {
				svcSelf.on(recallPref.current, ({ value }) => {
					syncRecallConfig(openStore(), readPreferenceValue(RecallPreference, value));
				});
			}

			const buildStatus = () => {
				const s = openStore();
				const synth = s.synthConfig();
				return {
					pendingSignals: s.pendingSignals(),
					lastConsolidationAtMs: s.lastConsolidationAtMs(),
					synthEnabled: synth.enabled,
					synthModelId: synth.model?.model ?? null,
					targetSession: (s.targetSession() as SessionId | null) ?? null,
					pendingWrites: s.pendingWritesCount(),
					recallEnabled: s.recallConfig().enabled,
				};
			};

			return {
				status: async () => buildStatus(),
				recordSignal: async ({ session, excerpt }, ctx) => {
					if (ctx.principal?.kind === "worker" && ctx.principal.session !== session) {
						throw forbidden("viperfx.dreamwiki: a worker can only record signals for its own session");
					}
					// Server timestamp: caller-supplied times are ignored (no future-dated or spoofed signals).
					openStore().recordSignal(session, excerpt, Date.now());
					return { recorded: true as const };
				},
				consolidate: async ({ day, force, trigger, deliver }) => {
					const s = openStore();
					const nowMs = Date.now();
					// Default to the Toronto journal day for this run (00:00–05:00 counts as the previous day); an explicit
					// `day` from the caller wins.
					const dayIso = day ?? consolidationDayFor(nowMs);
					const result = await s.consolidate({
						dayIso,
						nowMs,
						trigger: trigger ?? "manual",
						force: force ?? false,
						config: s.synthConfig(),
						synthesize,
						resolveProjects,
						deliver: deliver ?? false,
						targetSession: s.targetSession(),
						newPendingId: () => uuidv7(),
					});
					if (result.delivery !== "delivered") return result;
					const sent = await flushPending(s);
					if (result.pendingId && !sent.includes(result.pendingId)) {
						return {
							...result,
							delivery: "failed" as const,
							reason: "Delivery to the target session failed; it will be retried next run.",
						};
					}
					return result;
				},
				confirmWrite: async ({ pendingId, ok, detail }) => {
					const confirmed = openStore().resolvePending(pendingId, ok, Date.now(), detail);
					return { confirmed };
				},
				// The worker's inject hook reads the stored recall config each cadence. No bearer token crosses the wire:
				// the config carries only the key-file path and env-var name; the worker reads the value locally.
				recallConfig: async () => openStore().recallConfig(),
			};
		},
		{
			// Workers and servers may capture signals, consolidate, and confirm writes; persons only as the machine owner.
			admit: (params, principal, admitSelf) => {
				if (principal?.kind === "worker" || principal?.kind === "server") return constant(allow({}));
				if (principal === undefined) return constant(deny("viperfx.dreamwiki: authentication required"));
				return admitOwner(params, principal, admitSelf);
			},
		},
	);
});
