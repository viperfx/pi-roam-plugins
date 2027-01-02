import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import styles from "../decision-form.module.css";
import { DecisionForm } from "../decision-form.tsx";
import { EMPTY_REPLY, MAX } from "../decisions.ts";
import { BLOCKER, CHECKLIST } from "../fixtures.ts";
import { PREVIEW_LABELS as labels } from "../labels.ts";

const noop = () => {};
// Supply the preview's own fields for rows whose live component reveals them on demand.

const form = (decision: typeof CHECKLIST, mode: "full" | "compact", extra = {}) => {
	const ownWords = decision.questions.filter(({ choices }) => choices !== undefined);
	let at = 0;
	return render(
		h(DecisionForm, {
			decision,
			labels,
			mode,
			onDecline: noop,
			onDefer: noop,
			onReply: noop,
			onSubmit: noop,
			reply: EMPTY_REPLY,
			status: { kind: "open" },
			...extra,
		}),
		{ identifierPrefix: `decision-${mode}-` },
	).replace(/(<button[^>]* data-decision-say=""[^>]*>[^<]*<\/button>)/g, (button) => {
		const question = ownWords[at++];
		if (!question) return button;
		return (
			button +
			render(
				h("textarea", {
					className: styles.field,
					"aria-label": labels.wordsFor(question.question),
					"data-df-words": "",
					hidden: true,
					maxLength: MAX.words,
					placeholder: labels.orWordsPlaceholder,
					rows: 1,
				}),
			)
		);
	});
};

export default {
	group: "collaborate",
	summary: "Answer a decision: choices, one's own words, suggestions, an explicit Send, and Defer apart from Decline.",
	entry: "Pure: [`checkReply`, `withSuggested`, `formStatus`](decisions.ts). Web: [`DecisionForm`](decision-form.tsx). Fixtures: [checklist and goal blocker](fixtures.ts).",
	caption:
		"Suggestions fill only unanswered questions. Nothing is sent until Send. Decide later leaves it open and Decline is a separate, explicit choice.",
	html: `<div class="df">
		<div data-decision="checklist">${form(CHECKLIST, "full", { explanation: "Proposed by the agent. Nothing changes until you send." })}<output class="df-out" data-df-out></output></div>
		<div data-decision="blocker">${form(BLOCKER, "compact", { onDefer: undefined })}<output class="df-out" data-df-out></output></div>
	</div>`,
};
