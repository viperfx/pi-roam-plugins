// English labels for the preview and the tests. A plugin passes its own translated `DecisionLabels`.
import type { DecisionLabels } from "./decision-form.tsx";

export const PREVIEW_LABELS: DecisionLabels = {
	many: "Questions",
	pickSeveral: "Pick as many as you like.",
	yourWords: "In your words",
	wordsFor: (question) => `In your words: ${question}`,
	answerPlaceholder: "Your answer",
	orWordsPlaceholder: "Or in your words",
	toAll: "To all of it",
	toAllPlaceholder: "Anything to all of it",
	suggested: "Suggested",
	send: (answered, all) => (answered > 0 && answered < all ? `Send ${answered} of ${all}` : "Send"),
	allAsSuggested: "All as suggested",
	restAsSuggested: "Rest as suggested",
	defer: "Decide later",
	deferHint: "Leaves it open. Nothing is sent.",
	decline: "Decline",
	declineHint: "Says that no answer comes, which is neither a yes nor a no",
	issue: (issue) =>
		issue === "empty"
			? "Pick something, or write"
			: issue === "too-long"
				? "That is too long"
				: issue === "choice-count"
					? "Check how many choices are selected"
					: "That is not a choice",
	readOnly: "Whoever may answer this can reply to it.",
	replied: "You replied. It stays open for others.",
	settled: (mine, outcome) => outcome ?? (mine ? "Settled by your reply." : "Another person answered first."),
	stale: "The questions changed. Your draft is kept: review it before sending.",
};
