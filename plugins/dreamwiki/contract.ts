// Shared wire schemas, the owner preference, and the server contract for `viperfx.dreamwiki`. The service is reached
// by the session worker (capture + the "consolidate now" tool) and by the nightly server job.

import {
	bool,
	int,
	lit,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { dreamwikiPlugin } from "./plugin.ts";

/** The default synthesis instruction. Session activity is untrusted; the synthesizer adds a no-injection guard too. */
export const DEFAULT_SYNTH_PROMPT =
	"Consolidate these session turn signals into a concise, durable Markdown daily memory section. The signals are already grouped by the active Roam project each session belongs to: produce one `### <Project>` subsection per project (keeping the given project names and order), and under each, bullet points highlighting decisions, completed outcomes, and open follow-ups for that project's work, omitting transient noise. Output clean Markdown with `###` project subheadings and bullets only, without any `#` or `##` heading.";

/**
 * The recommended synthesis model id (Claude Haiku 4.5) and the documented upgrade (Claude Sonnet 5). A `ModelChoice`
 * also needs a provider *thing* id, which is per-Pi and so cannot be a hard-coded default: the owner picks the model
 * (provider + id) in Preferences, and until they do, consolidation falls back to the deterministic digest.
 */
export const DEFAULT_SYNTH_MODEL_ID = "claude-haiku-4-5";
export const UPGRADE_SYNTH_MODEL_ID = "claude-sonnet-5";

/**
 * The nightly consolidation schedule, keyed to the America/Toronto calendar so the just-ended day's `journal-<date>`
 * matches the Grok bots' note (they write 22:00-23:30 America/Toronto). rcarmo.scheduler takes a per-job IANA
 * `timezone`, so the job fires at 02:00 America/Toronto (after midnight ET, across DST) and consolidates the day that
 * just ended. M1 contributes this; live per-owner override is Milestone 2.
 */
export const DEFAULT_CRON = "0 2 * * *";
export const DEFAULT_TIMEZONE = "America/Toronto";

/**
 * The recall budget passed to the Hindsight knowledge-bank `/search` endpoint: `low`/`mid`/`high` trade retrieval
 * depth for latency (`mid` was ~85–95 ms against the live forge bank). Mirrors Hindsight's own `ReflectBudget`.
 */
export const RecallBudgetSchema = oneOf("low", "mid", "high");
export type RecallBudget = Static<typeof RecallBudgetSchema>;

/** The default Hindsight REST base, knowledge bank, key-file path and env var name — the live forge deployment. */
export const DEFAULT_RECALL_SERVER_URL = "http://127.0.0.1:8888";
export const DEFAULT_RECALL_BANK = "wiki-kb";
export const DEFAULT_RECALL_API_KEY_PATH = "~/.config/hindsight/api.env";
export const DEFAULT_RECALL_API_KEY_ENV = "HINDSIGHT_API_TENANT_API_KEY";

/**
 * The recall (read-half) setting: whether to auto-inject recalled wiki passages before an agent turn, and how. The
 * bearer token is NEVER part of this config — only the on-machine file path and the env-var NAME to read it from are
 * stored; the worker reads the value locally from that file and never puts it on the wire or in any preference/UI.
 */
export const RecallConfigSchema = obj({
	/** Master switch for auto-inject. Off by default: nothing changes until the owner opts in. */
	enabled: bool(),
	/** Hindsight REST base (no trailing slash needed). */
	serverUrl: str({ min: 1, max: 500 }),
	/** The knowledge-bank id to search. */
	bank: str({ min: 1, max: 200 }),
	/** Search depth passed to `/search`. */
	budget: RecallBudgetSchema,
	/** Total recalled-text budget passed as `max_tokens`. */
	maxTokens: int({ min: 1, max: 20_000 }),
	/** Cap on how many passages are injected per turn. */
	maxResults: int({ min: 1, max: 20 }),
	/** Re-query cadence: 0 = first turn of a conversation + after compaction; N = every N user turns. */
	everyTurns: int({ min: 0, max: 1000 }),
	/** Hard per-query deadline in ms; on timeout, inject nothing (fail open). */
	timeoutMs: int({ min: 1, max: 60_000 }),
	/** The on-machine file holding the bearer token (a `KEY=value` env file). `~` is expanded to the home dir. */
	apiKeyPath: str({ min: 1, max: 1000 }),
	/** The env-var NAME to read from `apiKeyPath` (never the value). */
	apiKeyEnv: str({ min: 1, max: 200 }),
});
export type RecallConfig = Static<typeof RecallConfigSchema>;

/** Recall off by default, pointed at the live forge Hindsight `wiki-kb` knowledge bank with the plan's defaults. */
export const DEFAULT_RECALL: RecallConfig = {
	enabled: false,
	serverUrl: DEFAULT_RECALL_SERVER_URL,
	bank: DEFAULT_RECALL_BANK,
	budget: "mid",
	maxTokens: 1500,
	maxResults: 4,
	everyTurns: 0,
	timeoutMs: 800,
	apiKeyPath: DEFAULT_RECALL_API_KEY_PATH,
	apiKeyEnv: DEFAULT_RECALL_API_KEY_ENV,
};

/** The synthesis setting: whether to call a model, which model (provider + id), and the editable prompt. */
export const SynthConfigSchema = obj({
	enabled: bool(),
	model: union([ModelChoice, nul()]),
	prompt: str({ min: 1, max: 4000 }),
});
export type SynthConfig = Static<typeof SynthConfigSchema>;

/** Synthesis on by default; model unset (owner picks Claude Haiku in Preferences); default prompt. */
export const DEFAULT_SYNTH: SynthConfig = {
	enabled: true,
	model: null,
	prompt: DEFAULT_SYNTH_PROMPT,
};

/** What happened to the wiki hand-off at consolidation time. The write itself completes asynchronously in the agent turn. */
export const DeliverySchema = oneOf("delivered", "no_target", "dry_run", "failed");
export type Delivery = Static<typeof DeliverySchema>;

/**
 * The outcome of one consolidation run: the produced note and how it was handed off.
 *
 * The wiki write runs in a separate agent turn, so it is **asynchronous**: `delivery` says what happened to the
 * hand-off now (`delivered` = sent to the target session's agent; `no_target` = no target session configured;
 * `dry_run` = delivery was not requested; `failed` = the send threw). The write is confirmed later when the agent
 * calls `confirmWrite` — `wrote` is therefore `false` at return and becomes true on the stored pending record, visible
 * via `status`. `pendingId` identifies the pending-note record the agent confirms.
 */
export const ConsolidationResultSchema = obj({
	day: str(),
	noteName: str(),
	markdown: str(),
	signalsProcessed: int({ min: 0 }),
	sessionsCovered: int({ min: 0 }),
	synthesized: bool(),
	model: union([str(), nul()]),
	tokens: int({ min: 0 }),
	trigger: oneOf("manual", "scheduled"),
	delivery: DeliverySchema,
	pendingId: union([str(), nul()]),
	reason: union([str(), nul()]),
	/** Confirmed-written at return time (always `false`; the agent confirms the write asynchronously). */
	wrote: bool(),
});
export type ConsolidationResult = Static<typeof ConsolidationResultSchema>;

/** A read of the capture/consolidation state. */
export const StatusSchema = obj({
	pendingSignals: int({ min: 0 }),
	lastConsolidationAtMs: union([int({ min: 0 }), nul()]),
	synthEnabled: bool(),
	synthModelId: union([str(), nul()]),
	targetSession: union([SessionId, nul()]),
	pendingWrites: int({ min: 0 }),
	/** Whether auto-inject recall is enabled in the stored config. */
	recallEnabled: bool(),
});
export type Status = Static<typeof StatusSchema>;

/** Owner preference: the synthesis model and prompt. Owner-scoped, mirroring Dream's synthesizer preference. */
export const SynthPreference = dreamwikiPlugin.preference<SynthConfig>("synthesizer", {
	version: 1,
	schema: SynthConfigSchema,
	default: DEFAULT_SYNTH,
});

/**
 * Owner preference: the session whose agent writes the consolidated note to the wiki. The write must run in an agent
 * turn (server/root code cannot call the executor wiki MCP tool directly), so the owner points the plugin at a session
 * they trust (e.g. a dedicated "Memory" session). Unset (`null`) => consolidation produces the note but does not write
 * it (`delivery: "no_target"`).
 */
export const TargetSessionPreference = dreamwikiPlugin.preference<string | null>("target-session", {
	version: 1,
	schema: union([SessionId, nul()]),
	default: null,
});

/**
 * Owner preference: the recall (read-half) config — whether and how to auto-inject recalled wiki passages before an
 * agent turn. Owner-scoped, synced into the store so the (principal-less) worker can read it via `recallConfig`. The
 * bearer token is never part of this preference; only the key-file path and env-var name are (see `RecallConfig`).
 */
export const RecallPreference = dreamwikiPlugin.preference<RecallConfig>("recall", {
	version: 1,
	schema: RecallConfigSchema,
	default: DEFAULT_RECALL,
});

/**
 * The server service. A worker records its own session's signals and runs "consolidate now"; the nightly server job
 * runs `consolidate` with `trigger: "scheduled"`.
 */
export const DreamwikiService = dreamwikiPlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		recordSignal: method(obj({ session: SessionId, excerpt: str({ max: 2000 }) }), obj({ recorded: lit(true) })),
		consolidate: method(
			obj({
				day: opt(str({ min: 10, max: 10 })),
				force: opt(bool()),
				trigger: opt(oneOf("manual", "scheduled")),
				/** Hand the note to the target session's agent to write. Default `false` (dry run: produce but don't write). */
				deliver: opt(bool()),
			}),
			ConsolidationResultSchema,
		),
		/** The write-turn agent reports the wiki write's outcome, closing the durability loop for a pending note. */
		confirmWrite: method(
			obj({ pendingId: str({ min: 1, max: 200 }), ok: bool(), detail: opt(str({ max: 2000 })) }),
			obj({ confirmed: bool() }),
		),
		status: method(obj({}), StatusSchema),
		/**
		 * The stored recall config (no bearer token — only the key-file path and env-var name), read by the session
		 * worker's inject hook each cadence to decide whether and how to recall.
		 */
		recallConfig: method(obj({}), RecallConfigSchema),
	},
});
