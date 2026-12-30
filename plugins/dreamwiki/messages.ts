// English strings for `viperfx.dreamwiki`'s web facet (sentence case per Pi Roam `docs/names.md`).

import { dreamwikiPlugin } from "./plugin.ts";

export const messages = dreamwikiPlugin.messages({
	en: {
		sectionTitle: "Dream Wiki",
		sectionLead:
			"Configure nightly memory consolidation: the model that synthesizes the daily journal, the session whose agent writes it to the wiki, and whether agent turns recall relevant wiki passages.",

		recallHeading: "Wiki recall",
		recallLead:
			"When on, each agent turn can be prepended with relevant passages recalled from the Tolaria wiki (via Hindsight). The passages are injected as untrusted background for that turn only — never written to the conversation — and recall fails open (injects nothing) on any error or timeout. The read half of the memory loop; the nightly journal stays the only write path.",
		recallEnableLabel: "Recall wiki passages into agent turns",
		recallEnableDescription:
			"Off by default. The Hindsight API key is read on the machine from a file you configure elsewhere — it is never entered or stored here.",
		recallUrlLabel: "Hindsight server URL",
		recallUrlDescription: "The Hindsight REST base, e.g. http://127.0.0.1:8888.",
		recallBankLabel: "Knowledge bank",
		recallBankDescription: "The knowledge-bank id to search, e.g. wiki-kb.",
		recallBudgetLabel: "Search depth",
		recallBudgetDescription: "Trades retrieval depth for latency: low is fastest, high is deepest.",
		recallCadenceLabel: "Re-query cadence (turns)",
		recallCadenceDescription:
			"0 = recall once at the start of a conversation and after each compaction; N = re-query every N turns.",
		recallSaveButton: "Save recall settings",
		recallSavedNote: "Recall is enabled.",
		recallOffNote: "Recall is off.",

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
		syncSummary: (model: string, target: string, recall: string) =>
			`Stored — synthesis model: ${model}, target session: ${target}, recall: ${recall}.`,
		syncRecallOn: "on",
		syncRecallOff: "off",
		syncNone: "none",
		syncConfigured: "chosen",
		syncOwnerOnly: "Only the machine owner can configure Dream Wiki.",

		saveFailed: "Couldn't save the setting.",
	},
});
