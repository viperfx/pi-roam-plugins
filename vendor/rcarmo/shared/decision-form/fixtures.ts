// Synthetic decisions for the tests and the preview. Fictional data only.

import type { Decision } from "./decisions.ts";

/** A proposed checklist ordering: two choices and a free-text question, with a suggestion. */
export const CHECKLIST: Decision = {
	about: "Order the release checklist",
	questions: [
		{
			id: "first",
			question: "Which step goes first?",
			because: "The order can be changed later, either way.",
			choices: ["Run the tests", "Write the notes"],
			suggested: ["Run the tests"],
		},
		{
			id: "also",
			question: "Which of these go in?",
			choices: ["Changelog", "Version bump", "Announcement"],
			several: true,
			suggested: ["Changelog", "Version bump"],
		},
		{ id: "name", question: "What is the release called?" },
	],
};

/** A goal blocker: one question, no suggestion, answered in words or by a choice. */
export const BLOCKER: Decision = {
	about: "Goal blocked",
	questions: [
		{
			id: "blocker",
			question: "The budget is spent. What should happen?",
			because: "Nothing resumes until you say so.",
			choices: ["Raise the budget", "Stop the goal"],
		},
	],
};
