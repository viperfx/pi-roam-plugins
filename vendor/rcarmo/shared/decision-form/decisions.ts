// What a decision asks and what comes back, as plain data, and the rules for filling it in. No React, no Pi Roam, no I/O.
//
// Pi-side adapters for the verbatim Kurowire excerpts in upstream/. Stable IDs and the visible answer projection
// belong here; the original server draft, request and delivery protocol are outside the component.

import {
	answeredBy as answeredAt,
	replyText as formatReply,
	isSaid,
	MAX,
	MOST,
	type Reply as PositionalReply,
	type Said,
} from "./upstream/kept.ts";
import { withSuggested as fillSuggested, NOTHING } from "./upstream/suggestions.ts";

export { isSaid, MAX, MOST, NOTHING, type Said };

export interface DecisionQuestion {
	/** Stable across edits and reorderings: answers are keyed by it. */
	readonly id: string;
	readonly question: string;
	/** What hangs on it: only what they need to decide. */
	readonly because?: string;
	/** What can be picked. Without it the answer is in words. */
	readonly choices?: readonly string[];
	/** Whether more than one choice may be picked. */
	readonly several?: boolean;
	/** The choices the asker would take, word for word. They only fill questions nothing was said to. */
	readonly suggested?: readonly string[];
}

export interface Decision {
	/** What it is about, in a few words: its heading. */
	readonly about: string;
	readonly questions: readonly DecisionQuestion[];
}

/** What is said to a decision: to each question by its id, and to all of it. */
export interface Reply {
	readonly each: Readonly<Record<string, Said>>;
	readonly all: string;
}

/** An answer for review, containing only open fields the form displayed. */
export type SubmittedReply = Omit<Reply, "all"> & { readonly all?: string };
export const EMPTY_REPLY: Reply = { each: {}, all: "" };

/** Draft ids can match Object property names; only entries the person actually owns count. */
export const saidAt = (each: Reply["each"], id: string): Said | undefined =>
	Object.hasOwn(each, id) ? each[id] : undefined;

const position = (reply: SubmittedReply, order: readonly string[]): PositionalReply => ({
	each: order.map((id) => saidAt(reply.each, id)),
	all: reply.all ?? "",
});
const indices = (order: readonly string[], ids: readonly string[]) =>
	order.flatMap((id, at) => (ids.includes(id) ? [at] : []));
const idsOf = ({ questions }: Decision) => questions.map(({ id }) => id);

/** Why a decision can't be answered as it is asked: one entry per fault, empty when it can. */
export function checkDecision({ about, questions }: Decision): readonly string[] {
	const faults: string[] = [];
	if (about.trim() === "" || about.length > MAX.about) {
		faults.push(`about must have 1 to ${MAX.about} characters`);
	}
	if (questions.length < 1 || questions.length > MOST.questions) {
		faults.push(`a decision has 1 to ${MOST.questions} questions`);
	}
	const ids = new Set<string>();
	for (const { id, question, because, choices, suggested, several = false } of questions) {
		if (id === "" || ids.has(id)) {
			faults.push(`question id "${id}" is empty or repeated`);
		}
		ids.add(id);
		if (question.trim() === "" || question.length > MAX.question) {
			faults.push(`"${id}": the question must have 1 to ${MAX.question} characters`);
		}
		if ((because?.length ?? 0) > MAX.because) {
			faults.push(`"${id}": what hangs on it is longer than ${MAX.because} characters`);
		}
		if (choices === undefined) {
			if (suggested !== undefined && suggested.length > 0) {
				faults.push(`"${id}": suggested needs choices`);
			}
			continue;
		}
		if (
			choices.length < 2 ||
			choices.length > MOST.choices ||
			choices.some((c) => c === "" || c.length > MAX.choice)
		) {
			faults.push(`"${id}": 2 to ${MOST.choices} choices of up to ${MAX.choice} characters`);
		}
		if (new Set(choices).size < choices.length) {
			faults.push(`"${id}": two choices are the same`);
		}
		if (suggested && (new Set(suggested).size !== suggested.length || (!several && suggested.length > 1))) {
			faults.push(`"${id}": suggestions must contain distinct choices and respect the selection limit`);
		}
		for (const each of suggested ?? []) {
			if (!choices.includes(each)) {
				faults.push(`"${id}": "${each}" is suggested, but it is no choice`);
			}
		}
	}
	return faults;
}

/** Which of the open questions `left` a reply answers. Words to all of it alone answer all of it. */
export function answeredBy(reply: SubmittedReply, left: readonly string[]): readonly string[] {
	return answeredAt(
		position(reply, left),
		left.map((_, at) => at),
	).map((at) => left[at]!);
}

export type ReplyIssue = "empty" | "too-long" | "unknown-choice" | "choice-count";
type ReplyCheck =
	| { readonly ok: true; readonly answered: readonly string[] }
	| { readonly ok: false; readonly issue: ReplyIssue };

/** Check only answers to known, open questions. The caller still owns authorisation. */
export function checkReply(
	decision: Decision,
	reply: SubmittedReply,
	left: readonly string[] = idsOf(decision),
): ReplyCheck {
	if ((reply.all?.length ?? 0) > MAX.words) return { ok: false, issue: "too-long" };
	const open = decision.questions.filter(({ id }) => left.includes(id));
	for (const { id, choices, several } of open) {
		const said = saidAt(reply.each, id);
		if (said === undefined) continue;
		if (said.words.length > MAX.words) return { ok: false, issue: "too-long" };
		if (said.picks.some((pick) => !choices?.includes(pick))) return { ok: false, issue: "unknown-choice" };
		if ((!several && said.picks.length > 1) || new Set(said.picks).size !== said.picks.length) {
			return { ok: false, issue: "choice-count" };
		}
	}
	const answered = answeredBy(
		reply,
		open.map(({ id }) => id),
	);
	return answered.length === 0 ? { ok: false, issue: "empty" } : { ok: true, answered };
}

/** Project an answer before validation or delivery. Nothing here mutates the full private draft. */
export function prepareSubmission(
	decision: Decision,
	draft: Reply,
	left: readonly string[],
	showGeneralAnswer: boolean,
): (Extract<ReplyCheck, { ok: true }> & { readonly reply: SubmittedReply }) | Extract<ReplyCheck, { ok: false }> {
	const each = Object.fromEntries(
		decision.questions.flatMap(({ id }) => {
			const said = left.includes(id) ? saidAt(draft.each, id) : undefined;
			return isSaid(said) ? [[id, { picks: [...said.picks], words: said.words }] as const] : [];
		}),
	);
	const reply = { each, ...(showGeneralAnswer ? { all: draft.all } : {}) };
	const check = checkReply(decision, reply, left);
	return check.ok ? { ...check, reply } : check;
}

/** Map Kurowire’s positional fill back to stable IDs, leaving the rest of the private draft alone. */
export function withSuggested(decision: Decision, reply: Reply, left: readonly string[]): Reply {
	const order = idsOf(decision);
	const original = position(reply, order);
	const filled = fillSuggested(decision, original, indices(order, left));
	const updates = order.flatMap((id, at) => {
		const answer = filled.each[at];
		return answer !== original.each[at] && isSaid(answer) ? [[id, answer] as const] : [];
	});
	return updates.length ? { ...reply, each: { ...reply.each, ...Object.fromEntries(updates) } } : reply;
}

/** Whether a suggestion could still fill something in. */
export const hasSuggestion = (decision: Decision, reply: Reply, left: readonly string[]): boolean =>
	withSuggested(decision, reply, left) !== reply;

/** Bounds a reply to the limits of the decision, dropping what is not part of it. */
export function clampReply({ questions }: Decision, { each, all }: Reply): Reply {
	return {
		each: Object.fromEntries(
			questions.flatMap(({ id, choices, several }) => {
				const said = saidAt(each, id);
				return said === undefined
					? []
					: [
							[
								id,
								{
									picks: [...new Set(said.picks.filter((pick) => choices?.includes(pick)))].slice(
										0,
										several ? MOST.choices : 1,
									),
									words: said.words.slice(0, MAX.words),
								},
							],
						];
			}),
		),
		all: all.slice(0, MAX.words),
	};
}

/** What a reader sees of an answer. This is text for the caller to place; nothing here sends it. */
export function replyText(decision: Decision, reply: SubmittedReply, left: readonly string[]): string {
	const order = idsOf(decision);
	return formatReply(decision, position(reply, order), indices(order, left));
}

/** The same for an explicit decline. It is neither a yes nor a no, and not a deferral either. */
export const declineText = ({ about, questions }: Decision, left: readonly string[]): string =>
	[
		`[No answer to what you asked: ${about}]`,
		...questions.filter(({ id }) => left.includes(id)).map(({ question }) => question),
		"The person declined this. It is neither a yes nor a no: go on as you think right with what you may do, or leave it.",
	].join("\n");

/** What the owner of the request says about it, as far as this view is concerned. The owner decides who counts and when it is settled. */
export interface RequestFacts {
	/** Whether the owner admits this person as an answerer now. Check again after a refresh or reconnect. */
	readonly mayAnswer: boolean;
	/** Whether this person's own response was accepted. */
	readonly iReplied: boolean;
	/** Whether the request as a whole is settled, and what the permitted outcome says, if the owner shows it. */
	readonly settled: boolean;
	readonly outcome?: string | undefined;
	/** Whether a submission of this view is in flight. */
	readonly submitting?: boolean;
	/** Whether the revision this draft was made against is still the current one. */
	readonly current?: boolean;
}

export type FormStatus =
	| { readonly kind: "open" }
	| { readonly kind: "pending" }
	/** Nobody here may answer: the form shows the questions and nothing to press. */
	| { readonly kind: "read-only" }
	/** My response was accepted and the request is still open: others may still answer. */
	| { readonly kind: "replied" }
	/** Settled, by my response or another's. `mine`: whether it was mine. The draft is kept off the screen, not sent. */
	| { readonly kind: "settled"; readonly mine: boolean; readonly outcome: string | undefined }
	/** The questions changed under this draft: the draft is kept, and sending needs a new look. */
	| { readonly kind: "stale" };

/**
 * One place that decides whether the form may be answered. “I replied” and “the request is settled” are different facts: a
 * quorum request stays open after my response, and a first-response request is settled by whoever answered first, which
 * disables a stale form without sending it again.
 */
export function formStatus(facts: RequestFacts): FormStatus {
	if (facts.settled) {
		return { kind: "settled", mine: facts.iReplied, outcome: facts.outcome };
	}
	if (!facts.mayAnswer) {
		return { kind: "read-only" };
	}
	if (facts.submitting === true) {
		return { kind: "pending" };
	}
	if (facts.iReplied) {
		return { kind: "replied" };
	}
	return facts.current === false ? { kind: "stale" } : { kind: "open" };
}
