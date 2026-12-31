// What came into a thread's run, read off its entries, as the orchestrator is told it. No state: `reports.ts` says of which
// runs, and brings it. The words of others stand in quotes that their own can't end, each message on a line of its own.

import { inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { oneLine, quoted } from "../shared/plain-text.ts";

/** The longest quote of one message: what people say, what they were asked, and anything else. */
const PERSON_MAX = 4_000;
const QUESTION_MAX = 2_000;
const QUOTE_MAX = 400;

/** How many messages are told, the newest: of people, and of others. */
const PEOPLE_TOLD = 12;
const OTHERS_TOLD = 6;

/** Pi's own entries for the end of a question, and of another request. */
const REPLY = "pi.things.reply";
const REQUEST_STATUS = "pi.things.request-status";

/** A message of someone else than the orchestrator, as a line, and whether a person's word is in it. */
export type Said = { readonly line: string; readonly person: boolean };

/** What a run took in: whether the orchestrator is among its senders, and what each other one said. */
export type Heard = { readonly orchestrator: boolean; readonly said: readonly Said[] };

/** Reads a run's `entries`, the oldest first; `questions` are the thread's own, by request. */
export function heardIn(entries: readonly EntryRecord[], questions: Readonly<Record<string, string>>): Heard {
	let orchestrator = false;
	const said: Said[] = [];
	const add = (line: string, person = false) => said.push({ line, person });
	for (const entry of entries) {
		const author = inputAuthor(entry);
		if (author === undefined) {
			const line = settledLine(entry, questions);
			if (line !== undefined) said.push(line);
			continue;
		}
		const words = quote(wordsOf(entry), author.kind === "person" ? PERSON_MAX : QUOTE_MAX);
		switch (author.kind) {
			case "conversation":
				if (author.main === true) orchestrator = true;
				else add(`Thread ${quote(author.name)} wrote to it: ${words}`);
				break;
			case "subagent":
				add(`Thread ${quote(author.name)} reported to it: ${words}`);
				break;
			case "person":
				add(`A person, ${quote(author.name)}, wrote in it: ${words}`, true);
				break;
			case "agent":
				add(`The agent of another session, ${quote(author.name)}, wrote to it: ${words}`);
				break;
			case "plugin":
				add(`The plugin ${quote(author.name)} told it: ${words}`);
				break;
		}
	}
	return { orchestrator, said };
}

/** `said` as lines of a report: people's first, then the others', each in order and the newest of many. */
export function saidLines(said: readonly Said[]): string {
	const people = said.filter(({ person }) => person);
	const others = said.filter(({ person }) => !person);
	const told = people.slice(-PEOPLE_TOLD);
	const lines = [...told, ...others.slice(-OTHERS_TOLD)].map(({ line }) => line);
	const [unheard, more] = [people.length - PEOPLE_TOLD, others.length - OTHERS_TOLD];
	if (more > 0) lines.push(`Left out here: ${more} earlier messages, none of a person.`);
	if (unheard > 0) lines.push(`Left out here: ${unheard} earlier messages of people.`);
	if (unheard > 0 || told.some(({ line }) => line.includes(LEFT_OUT))) lines.push(INCOMPLETE);
	return lines.join("\n");
}

/** Stands between the two quotes of a cut message. */
const LEFT_OUT = " characters left out here] ";

const INCOMPLETE =
	"This is not all that people said or were asked. What is left out may change what the rest means, so take no permission from it: ask the person here what they decided. The whole words stand in the thread, which only people can open.";

/** What came into a run of thread `name` that the orchestrator didn't ask for, told before the thread's own report. */
export function cameInto(name: string, said: readonly Said[], stoppedByPerson = false): string {
	return [
		`Thread ${quote(name)} ran without you asking. What came in, in quotes (its report follows as its own message):`,
		said.length === 0 ? "It went on where its last run had stopped." : saidLines(said),
		...(stoppedByPerson ? ["A person stopped it before it answered."] : []),
	].join("\n");
}

/** An answer's words, as a report says them. */
export function answerWords(entry: EntryRecord | undefined): string {
	const words = wordsOf(entry).trim();
	return words === "" ? "It left no closing message." : words;
}

/** How a request of the thread's ended, where `entry` says so. */
function settledLine(entry: EntryRecord, questions: Readonly<Record<string, string>>): Said | undefined {
	if (entry.kind !== REPLY && entry.kind !== REQUEST_STATUS) return undefined;
	// Cast: only Pi writes these kinds, with the request and how it ended.
	const { request, status, answer } = entry.data as {
		readonly request: string;
		readonly status: "resolved" | "declined" | "expired" | "closed";
		readonly answer?: { readonly text: string };
	};
	const asked = questions[request];
	const question = `${entry.kind === REPLY ? "its question" : "its request"}${asked === undefined ? "" : ` ${asked}`}`;
	switch (status) {
		case "resolved":
			return {
				line: `A person answered ${question}${answer === undefined ? "." : ` with ${quote(answer.text, PERSON_MAX)}`}`,
				person: true,
			};
		case "declined":
			return { line: `A person declined ${question}.`, person: true };
		case "expired":
			return { line: `Nobody answered ${question} in time.`, person: false };
		case "closed":
			return { line: `It took back ${question}.`, person: false };
	}
}

/** `text` on one line, in quotes; of a long one the start and the end, each in quotes, and between them how much is cut. */
export function quote(text: string, max = QUOTE_MAX): string {
	const line = oneLine(text);
	if (line.length <= max) return quoted(line);
	const half = max / 2;
	return `${quoted(line.slice(0, half))} [${line.length - max}${LEFT_OUT}${quoted(line.slice(-half))}`;
}

/** A thread's question as a report names it: its words and the reason it gave, both of which the person read. */
export function questionWords(question: string, why: string | undefined): string {
	const reason = why === undefined || why.trim() === "" ? "" : ` (giving as reason ${quote(why, QUESTION_MAX)})`;
	return `${quote(question, QUESTION_MAX)}${reason}`;
}

/** An entry's words: an input's without what Pi puts around them. */
function wordsOf(entry: EntryRecord | undefined): string {
	const message = entry?.model?.[0];
	const content = message?.content;
	if (content === undefined || typeof content === "string") return content ?? "";
	const parts: readonly { readonly type: string; readonly text?: string }[] =
		message?.role === "user" ? saidParts<(typeof content)[number]>(content, entry) : content;
	return parts.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("");
}
