// Verbatim excerpts from Kurowire v0.16.1 (869974225e197ad592db5c8f6eea120a32da1650).
// MIT, Copyright (c) 2026 Aleksandr Pasevin. Full text: ../../kurowire-MIT.txt.
// Source: questions/kept.ts. Local types replace the request schema in this excerpt.

export interface Said {
	readonly picks: readonly string[];
	readonly words: string;
}
export interface Matter {
	readonly about: string;
	readonly questions: readonly { readonly question: string; readonly suggested?: readonly string[] }[];
}
export interface Reply {
	readonly each: readonly (Said | undefined)[];
	readonly all: string;
}

/** The most letters of a matter's name, of a question, of what hangs on it, of a choice, and of one's own words. */
const MAX = { about: 40, question: 240, because: 500, choice: 80, words: 8000 };
/** The most questions in one matter, choices of one question, and things to look at first. */
const MOST = { questions: 6, choices: 6, look: 3 };

export const isSaid = (said: Said | undefined): said is Said =>
	said !== undefined && (said.picks.length > 0 || said.words.trim() !== "");

/** Which of the open questions `left` a reply answers. Words to all of it alone answer all of it. */
export function answeredBy({ each, all }: Reply, left: readonly number[]): readonly number[] {
	const said = left.filter((at) => isSaid(each[at]));
	return said.length === 0 && all.trim() !== "" ? left : said;
}

/** What was said to a question, as one line. */
const lineOf = ({ picks, words }: Said): string =>
	[picks.join(", "), words.trim() === "" ? "" : `“${words.trim()}”`].filter((part) => part !== "").join(". ");

/**
 * What the agent reads, and the person sees in the conversation: each question with what was said to it, so it means the
 * same after a compaction. `left`: what is open still.
 */
export function replyText({ about, questions }: Matter, { each, all }: Reply, left: readonly number[]): string {
	const numbered = (at: number, words: string) => (questions.length > 1 ? `${at + 1}. ${words}` : words);
	return [
		`[Answer to what you asked: ${about}]`,
		...questions.flatMap(({ question }, at) => {
			const said = each[at];
			return isSaid(said) ? [numbered(at, `${question} ${lineOf(said)}`)] : [];
		}),
		...(all.trim() === "" ? [] : [`${questions.length > 1 ? "To all of it: " : ""}“${all.trim()}”`]),
		...(left.length === 0
			? []
			: [
					`Not answered, and still open: ${left.map((at) => numbered(at, questions[at]?.question ?? "")).join(" ")}`,
				]),
	].join("\n");
}

export { MAX, MOST };
