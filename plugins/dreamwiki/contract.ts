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
	"Consolidate these session turn signals into a concise, durable Markdown daily memory section. Group related work by theme, highlight decisions, completed outcomes, and open follow-ups, and omit transient noise. Output clean Markdown with `##`/`###` subheadings and bullet points, without a top-level `#` title.";

/**
 * The recommended synthesis model id (Claude Haiku 4.5) and the documented upgrade (Claude Sonnet 5). A `ModelChoice`
 * also needs a provider *thing* id, which is per-Pi and so cannot be a hard-coded default: the owner picks the model
 * (provider + id) in Preferences, and until they do, consolidation falls back to the deterministic digest.
 */
export const DEFAULT_SYNTH_MODEL_ID = "claude-haiku-4-5";
export const UPGRADE_SYNTH_MODEL_ID = "claude-sonnet-5";

/** The nightly consolidation schedule (server timezone). M1 contributes this; live per-owner override is Milestone 2. */
export const DEFAULT_CRON = "0 3 * * *";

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

/** The outcome of one consolidation run: the produced note and how it was made. In M1 `wrote` is always `false`. */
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
	/** Whether the note was written to the wiki. Always `false` in Milestone 1 (sink lands in Milestone 2). */
	wrote: bool(),
});
export type ConsolidationResult = Static<typeof ConsolidationResultSchema>;

/** A read of the capture/consolidation state. */
export const StatusSchema = obj({
	pendingSignals: int({ min: 0 }),
	lastConsolidationAtMs: union([int({ min: 0 }), nul()]),
	synthEnabled: bool(),
	synthModelId: union([str(), nul()]),
});
export type Status = Static<typeof StatusSchema>;

/** Owner preference: the synthesis model and prompt. Owner-scoped, mirroring Dream's synthesizer preference. */
export const SynthPreference = dreamwikiPlugin.preference<SynthConfig>("synthesizer", {
	version: 1,
	schema: SynthConfigSchema,
	default: DEFAULT_SYNTH,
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
			}),
			ConsolidationResultSchema,
		),
		status: method(obj({}), StatusSchema),
	},
});
