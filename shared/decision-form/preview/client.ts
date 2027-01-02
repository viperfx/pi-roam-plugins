import {
	checkReply,
	type Decision,
	declineText,
	type Reply,
	replyText,
	type Said,
	saidAt,
	withSuggested,
} from "../decisions.ts";
import { BLOCKER, CHECKLIST } from "../fixtures.ts";

const DECISIONS: Record<string, Decision> = { checklist: CHECKLIST, blocker: BLOCKER };

/** Reads the draft from the form's own controls: it lives in this view and goes nowhere. */
function read(form: HTMLElement, decision: Decision): Reply {
	const rows = [...form.querySelectorAll<HTMLElement>("[data-question-id]")];
	const each = Object.fromEntries(
		decision.questions.map(({ id }): [string, Said] => {
			const row = rows.find((element) => element.dataset.questionId === id);
			const picks = [...(row?.querySelectorAll<HTMLInputElement>("input:checked") ?? [])].map(
				(input) => input.closest<HTMLElement>("[data-choice]")!.dataset.choice!,
			);
			return [id, { picks, words: row?.querySelector<HTMLTextAreaElement>("textarea:not([hidden])")?.value ?? "" }];
		}),
	);
	return { each, all: form.querySelector<HTMLTextAreaElement>("[data-decision-general] textarea")?.value ?? "" };
}

export default function mount(root: HTMLElement) {
	for (const host of root.querySelectorAll<HTMLElement>("[data-decision]")) {
		const decision = DECISIONS[host.dataset.decision!]!;
		const form = host.querySelector<HTMLFormElement>("form")!;
		const out = host.querySelector<HTMLOutputElement>("[data-df-out]")!;
		const ids = decision.questions.map(({ id }) => id);
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			const reply = read(form, decision);
			const checked = checkReply(decision, reply);
			const note = form.querySelector<HTMLOutputElement>("[data-decision-note]")!;
			note.value = checked.ok ? "" : checked.issue === "empty" ? "Pick something, or write" : "Check the answer";
			// Preview only: the text a caller could place. This page sends nothing.
			out.value = checked.ok
				? replyText(
						decision,
						reply,
						ids.filter((id) => !checked.answered.includes(id)),
					)
				: "";
		});
		for (const toggle of form.querySelectorAll<HTMLButtonElement>("[data-decision-say]")) {
			const field = toggle.parentElement?.querySelector<HTMLTextAreaElement>("[data-df-words]");
			if (!field) continue;
			toggle.addEventListener("click", () => {
				field.hidden = false;
				toggle.hidden = true;
				field.focus();
			});
			field.addEventListener("keydown", (event) => {
				if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat || field.value)
					return;
				event.preventDefault();
				field.hidden = true;
				toggle.hidden = false;
				toggle.focus();
			});
		}
		form.querySelector("[data-decision-suggested]")?.addEventListener("click", () => {
			const filled = withSuggested(decision, read(form, decision), ids);
			for (const row of form.querySelectorAll<HTMLElement>("[data-question-id]")) {
				const suggested = saidAt(filled.each, row.dataset.questionId!)?.picks ?? [];
				const unanswered =
					!row.querySelector(":checked") &&
					!row.querySelector<HTMLTextAreaElement>("textarea:not([hidden])")?.value.trim();
				for (const input of row.querySelectorAll<HTMLInputElement>("input")) {
					const choice = input.closest<HTMLElement>("[data-choice]")!.dataset.choice!;
					if (unanswered && suggested.includes(choice)) input.checked = true;
				}
			}
		});
		form.querySelector("[data-decision-defer]")?.addEventListener("click", () => {
			out.value = "Left open. Nothing was sent.";
		});
		form.querySelector("[data-decision-decline]")?.addEventListener("click", () => {
			out.value = declineText(decision, ids);
		});
	}
}
