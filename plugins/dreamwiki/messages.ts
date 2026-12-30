// English strings for `viperfx.dreamwiki`'s web facet (sentence case per Pi Roam `docs/names.md`).

import { dreamwikiPlugin } from "./plugin.ts";

export const messages = dreamwikiPlugin.messages({
	en: {
		sectionTitle: "Dream Wiki",
		sectionLead:
			"Configure nightly memory consolidation: the model that synthesizes the daily journal, and the session whose agent writes it to the wiki.",

		synthHeading: "Journal synthesis",
		synthEnableLabel: "Synthesize the daily journal with a model",
		synthEnableDescription:
			"When on, a model consolidates the day's session signals into Markdown. When off, consolidation falls back to the deterministic digest.",
		synthModelHint: "Claude Haiku 4.5 (Anthropic) is recommended; Claude Sonnet 5 for richer journals.",
		synthModelUnset: "No model chosen — consolidation uses the deterministic digest until a model is picked.",

		promptLabel: "Consolidation prompt",
		savePromptButton: "Save prompt",
		resetPromptButton: "Reset to default",

		targetHeading: "Wiki target session",
		targetLead:
			"The consolidated note is written to the wiki by an agent, so pick the session whose agent should write it (e.g. a dedicated Memory session). Unset means the note is produced but not written.",
		targetLabel: "Target session",
		targetDescription: "The session whose agent writes the consolidated note to the wiki.",
		targetNone: "No target session",
		targetPlaceholder: "Choose a session…",
		targetLoading: "Loading sessions…",
		targetEmpty: "No sessions found. Create a session first, then choose it here.",

		syncLoading: "Checking what the server has stored…",
		syncSummary: (model: string, target: string) =>
			`Stored for nightly consolidation — synthesis model: ${model}, target session: ${target}.`,
		syncNone: "none",
		syncConfigured: "chosen",
		syncOwnerOnly: "Only the machine owner can configure Dream Wiki.",

		saveFailed: "Couldn't save the setting.",
	},
});
