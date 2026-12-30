// Server facet for `viperfx.dreamwiki`: owns the owner-scoped `SignalStore`, serves `DreamwikiService` (capture +
// "consolidate now" + status), wires the optional model synthesizer, syncs the owner's synth preference into the
// store, and loosely contributes the nightly consolidation job to `rcarmo.scheduler.jobs`.
//
// Milestone 1 stops at producing the consolidated Markdown note (returned to the caller and logged); it does NOT write
// to the wiki. The sanctioned wiki write (handing the note to an agent turn that calls the executor wiki tool) is
// Milestone 2 — server/root code cannot call MCP tools directly (the `McpServerKind.call` capability is granted to
// agent principals only), so the write must run in an agent turn.

import { join } from "node:path";
import {
	allow,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	type Host,
	type KindName,
	type PiRoamPrincipal,
	plugin,
	type TableItem,
} from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { admitOwner, type InterfaceHolder, ServerRuntime, thingAs } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { type ModelDefinitionSource, ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import { DEFAULT_CRON, DreamwikiService, type SynthConfig, SynthPreference } from "./contract.ts";
import { dreamwikiPlugin } from "./plugin.ts";
import { SignalStore, type SynthesizeHook, utcDayOf } from "./store.ts";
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
	self.contribute(Preferences, [SynthPreference]);

	let store: SignalStore | undefined;
	let activeDataDir: string | undefined;

	let sharedServerHost: Host<PiRoamPrincipal> | undefined;
	let sharedDefinitions: ReadonlyMap<KindName, TableItem<ModelDefinitionSource>> = new Map();
	let sharedHoldProvider: InterfaceHolder<typeof ModelProvider> | undefined;

	// The synthesis hook handed to the store: resolves the owner-chosen provider/model and runs one `pi-ai` call.
	const synthesize: SynthesizeHook = async ({ config, digest, dayIso, signalsCount }) => {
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
		});
	};

	const ensureStore = (dataDir: string): SignalStore => {
		if (!store || activeDataDir !== dataDir) {
			store?.close();
			activeDataDir = dataDir;
			store = new SignalStore(join(dataDir, "dreamwiki", "signals.sqlite"));
		}
		return store;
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

	// The nightly consolidation job. Runs the same deterministic pipeline as "consolidate now" over yesterday's UTC
	// day (so a 03:00 run consolidates the day that just ended) and logs the produced note. No wiki write in M1.
	const nightlyJob: RegisteredServerJob = {
		id: "viperfx.dreamwiki.nightly",
		title: "Nightly memory consolidation (Dream Wiki)",
		cron: DEFAULT_CRON,
		run: async (nowMs) => {
			if (!activeDataDir) return;
			const s = ensureStore(activeDataDir);
			const dayIso = utcDayOf(nowMs - 86_400_000);
			const result = await s.consolidate({
				dayIso,
				nowMs,
				trigger: "scheduled",
				force: false,
				config: s.synthConfig(),
				synthesize,
			});
			console.log(
				`[viperfx.dreamwiki] nightly consolidation ${result.day}: ${result.signalsProcessed} signals / ` +
					`${result.sessionsCovered} sessions, synthesized=${result.synthesized}, wrote=${result.wrote}\n` +
					`--- note "${result.noteName}" ---\n${result.markdown}\n--- end note ---`,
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
			const openStore = () => ensureStore(runtime.value.dataDir);

			// One-way sync: when the owner views or changes the synth preference, persist it into the store so the
			// (principal-less) nightly job and "consolidate now" can read the current synthesis config.
			if (synthPref) {
				svcSelf.on(synthPref.current, ({ value }) => {
					const next: SynthConfig = readPreferenceValue(SynthPreference, value);
					const s = openStore();
					if (JSON.stringify(s.synthConfig()) !== JSON.stringify(next)) s.setSynthConfig(next);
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
				consolidate: async ({ day, force, trigger }) => {
					const s = openStore();
					const nowMs = Date.now();
					const dayIso = day ?? utcDayOf(nowMs);
					return s.consolidate({
						dayIso,
						nowMs,
						trigger: trigger ?? "manual",
						force: force ?? false,
						config: s.synthConfig(),
						synthesize,
					});
				},
			};
		},
		{
			// Workers and servers may capture signals and consolidate; persons only as the machine owner.
			admit: (params, principal, admitSelf) => {
				if (principal?.kind === "worker" || principal?.kind === "server") return constant(allow({}));
				if (principal === undefined) return constant(deny("viperfx.dreamwiki: authentication required"));
				return admitOwner(params, principal, admitSelf);
			},
		},
	);
});
