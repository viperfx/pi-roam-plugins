// Matter/One bounds and explicit suggestions adapted from pasevin/kurowire v0.17.1
// (08f98aef29f78bd15fb898ea98b1dc5a8871ab32), questions/kept.ts. See ../kurowire-MIT.txt.
import { arr, bool, described, invalid, obj, opt, type Static, str } from "@earendil-works/pi-roam/v1";
import {
	checkDecision,
	checkReply,
	clampReply,
	type Decision,
	MAX,
	MOST,
	prepareSubmission,
	type Reply,
	type SubmittedReply,
	saidAt,
} from "../decision-form/decisions.ts";

const Choice = str({ min: 1, max: MAX.choice });
const Question = obj({
	question: described(str({ min: 1, max: MAX.question }), "A question a person can answer without reading the chat."),
	because: opt(described(str({ max: MAX.because }), "The context needed to decide this question.")),
	choices: opt(
		described(arr(Choice, { min: 2, max: MOST.choices }), "Distinct exact choices. Omit for a question in words."),
	),
	several: opt(described(bool(), "Allow more than one choice.")),
	suggested: opt(
		described(
			arr(Choice, { max: MOST.choices }),
			"Required with choices: the exact suggested choices, or [] for no suggestion.",
		),
	),
});
export const matterFields = {
	about: described(str({ min: 1, max: MAX.about }), "Short heading for this one decision."),
	summary: opt(described(str({ max: MAX.because }), "Context that applies to the whole decision.")),
	questions: arr(Question, { min: 1, max: MOST.questions }),
	look: opt(
		described(
			arr(obj({ name: Choice, at: str({ min: 1, max: 2000 }) }), { max: MOST.look }),
			"Optional review references, displayed as plain text, never opened or fetched. Do not include secrets.",
		),
	),
};
export const Matter = obj(matterFields);
export type Matter = Static<typeof Matter>;

export const rows = ["q1", "q2", "q3", "q4", "q5", "q6"] as const;
export type Row = (typeof rows)[number];

export function toDecision(matter: Matter): Decision {
	return { about: matter.about, questions: matter.questions.map((question, at) => ({ ...question, id: rows[at]! })) };
}

/** Check semantic constraints the shape alone cannot express. The server also checks this on native raise. */
export function checkMatter(matter: Matter): void {
	const faults = checkDecision(toDecision(matter));
	if (
		faults.length ||
		matter.questions.some(({ choices, several, suggested }) =>
			choices === undefined
				? suggested !== undefined || several !== undefined
				: suggested === undefined || choices.some((choice) => choice.trim() === ""),
		)
	) {
		throw invalid(
			"args",
			"Invalid decision: use distinct nonblank choices, with exact suggestions (or []), and nonblank questions.",
		);
	}
}

const Said = obj({ picks: arr(Choice, { max: MOST.choices }), words: str({ max: MAX.words }) });
const Each = obj({ q1: opt(Said), q2: opt(Said), q3: opt(Said), q4: opt(Said), q5: opt(Said), q6: opt(Said) });
export const Draft = obj({ each: Each, all: str({ max: MAX.words }) });
export const Answer = obj({ each: Each, all: opt(str({ max: MAX.words })) });
export const openRows = (mask: number): Row[] => rows.filter((_, at) => (mask & (1 << at)) !== 0);
export const maskOf = (left: readonly string[]) =>
	rows.reduce((mask, id, at) => (left.includes(id) ? mask | (1 << at) : mask), 0);
export const initialMask = (input: Matter) => (1 << input.questions.length) - 1;
export const showsNote = (mask: number, full: boolean) => full && openRows(mask).length > 1;

/** Hidden rows are never read from a draft. The note exists only in the full form with at least two open rows. */
export function visibleDraft(matter: Matter, draft: Reply, mask: number, full: boolean): Reply {
	const clean = clampReply(toDecision(matter), draft);
	return {
		each: Object.fromEntries(
			openRows(mask).flatMap((key) => (clean.each[key] === undefined ? [] : [[key, clean.each[key]]])),
		),
		all: showsNote(mask, full) ? clean.all : "",
	};
}

export const MAX_REPLY_BYTES = 192_000;

export function project(matter: Matter, input: SubmittedReply, mask: number, full: boolean) {
	const decision = toDecision(matter);
	const left = openRows(mask);
	const all = showsNote(mask, full) ? input.all : undefined;
	const checked = checkReply(decision, { each: input.each, ...(all === undefined ? {} : { all }) }, left);
	if (!checked.ok) throw invalid("args", "Choose an available option or write an answer to an open question.");
	const result = prepareSubmission(decision, { each: input.each, all: all ?? "" }, left, all !== undefined);
	if (!result.ok) throw invalid("args", "No open question was answered.");
	const remaining = mask & ~maskOf(result.answered);
	const answers = [];
	const stillOpen = [];
	for (const [at, { id, question }] of decision.questions.entries()) {
		const label = { row: at + 1, question };
		const said = saidAt(result.reply.each, id);
		if (said) answers.push({ ...label, selected: said.picks, words: said.words.trim() });
		if (remaining & (1 << at)) stillOpen.push(label);
	}
	const noteForAll = result.reply.all?.trim();
	// Use a JSON list so two choices ["A", "B"] cannot read like one choice ["A, B"].
	const text = JSON.stringify({ about: decision.about, answers, ...(noteForAll ? { noteForAll } : {}), stillOpen });
	return { remaining, text };
}

/** Skip wording adapted from Kurowire v0.17.1 questions/kept.ts (skipText); this sends no draft. */
export function skipText(matter: Matter, mask: number): string {
	return [
		`[Skipped decision: ${matter.about}]`,
		...toDecision(matter)
			.questions.filter(({ id }) => openRows(mask).includes(id as Row))
			.map(({ question }) => question),
		"The person skipped the remaining questions. This is not consent or a rejection of an option.",
	].join("\n");
}
