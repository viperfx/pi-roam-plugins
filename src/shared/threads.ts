// The threads list as data: a project's threads by what they need from the person.

import { type EpochMs, matchesWords } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { SubagentRow } from "@earendil-works/pi-roam/v1/sessions";
import type { Notes, Outputs, Plan, Plans, ProjectFile, PullState, Pulls } from "../../contract.ts";
import { type Clock, isUnheard, NO_CLOCK, quietMinutes } from "./quiet.ts";

export type Group = "needs" | "ready" | "failed" | "working" | "waiting" | "idle" | "resolved";

/** The groups in the order the panel shows them. */
export const GROUPS: readonly Group[] = ["needs", "ready", "failed", "working", "waiting", "idle", "resolved"];

/** One thread as the panel lists it. */
export type Thread = {
	readonly conversation: ConversationKey;
	readonly name: string;
	readonly group: Group;
	/** What it waits for, else its own note. */
	readonly line: string | undefined;
	/** Its steps, when it gave any. */
	readonly plan: Plan | undefined;
	/** Durable's code of a failed run. */
	readonly reason: string | undefined;
	readonly at: EpochMs;
	/** For how many minutes it has been quiet at work; `unheard`: it never said anything, long after it began. */
	readonly quiet: number | "unheard" | undefined;
	/** The machine it works on; none: nowhere. */
	readonly machine: string | undefined;
	/** What it made, the newest first. */
	readonly files: readonly ProjectFile[];
	readonly pulls: readonly ThreadPull[];
};

/** A pull request as a thread shows it. */
export type ThreadPull = { readonly url: string; readonly number: string; readonly is: PullState | undefined };

/** What the list is made of. */
export type ThreadSource = {
	readonly open: readonly SubagentRow[];
	readonly archived: readonly SubagentRow[];
	readonly notes: Notes;
	readonly plans?: Plans;
	readonly outputs: Outputs;
	readonly pulls: Pulls;
	/** The question each conversation waits on a person for. */
	readonly questions: ReadonlyMap<string, string>;
	/** The time quiet threads are told by; none: none is. */
	readonly clock?: Clock;
};

/** Every thread by group, the newest activity first; only those matching `query` when it says something. */
export function threadGroups(source: ThreadSource, query = ""): ReadonlyMap<Group, readonly Thread[]> {
	const threads = [
		...source.open.map((row) => threadOf(row, source, false)),
		...source.archived.map((row) => threadOf(row, source, true)),
	]
		.filter(
			({ name, line, pulls }) =>
				query.trim() === "" ||
				matchesWords(
					`${name} ${line ?? ""} ${pulls.map(({ number, is }) => `#${number} ${is?.title ?? ""}`).join(" ")}`,
					query,
				),
		)
		.sort((a, b) => b.at - a.at);
	return new Map(GROUPS.map((group) => [group, threads.filter((thread) => thread.group === group)]));
}

/** One thread, resolved or not; none where the session has no such thread. */
export function threadIn(source: ThreadSource, conversation: ConversationKey): Thread | undefined {
	const is = (row: SubagentRow) => row.conversation === conversation;
	const open = source.open.find(is);
	const archived = open === undefined ? source.archived.find(is) : undefined;
	return open !== undefined ? threadOf(open, source, false) : archived && threadOf(archived, source, true);
}

function threadOf(
	row: SubagentRow,
	{ notes, plans, outputs, pulls, questions, clock = NO_CLOCK }: ThreadSource,
	archived: boolean,
): Thread {
	const question = questions.get(row.conversation);
	const output = outputs[row.conversation];
	const own = (output?.pulls ?? []).map((url) => ({ url, number: url.split("/").at(-1) ?? "", is: pulls[url]?.is }));
	const group = archived ? "resolved" : question !== undefined ? "needs" : restGroup(row, output?.status, own, clock);
	const unheard = group === "idle" && isUnheard(row, clock);
	return {
		files: (output?.files ?? []).toReversed(),
		pulls: own.toReversed(),
		conversation: row.conversation,
		name: row.name,
		group,
		quiet: unheard ? "unheard" : group === "working" ? quietMinutes(row, clock) : undefined,
		line: (archived ? undefined : question) ?? notes[row.conversation]?.line,
		plan: plans?.[row.conversation],
		reason: row.run.kind === "failed" ? row.run.reason : undefined,
		at: row.lastActivityAt,
		machine: row.location?.machine,
	};
}

/**
 * A resting thread's group: what it says, else ready while a pull request of its own is open for review. What its run
 * came to goes first.
 */
function restGroup(
	row: SubagentRow,
	status: Outputs[string]["status"],
	pulls: readonly ThreadPull[],
	clock: Clock,
): Group {
	const group = runGroup(row, clock);
	if (group !== "idle") return group;
	return status ?? (pulls.some(({ is }) => is?.state === "open") ? "ready" : "idle");
}

/** Whether a thread is at work now. */
export const isWorking = (row: SubagentRow, clock: Clock = NO_CLOCK) => runGroup(row, clock) === "working";

/** A thread its worker has not reported yet is starting, for a while: it works. */
function runGroup(row: SubagentRow, clock: Clock): Group {
	if (isUnheard(row, clock)) return "idle";
	if (row.run.kind === "failed") return "failed";
	return row.run.kind === "busy" || row.lastActivityAt === 0 ? "working" : "idle";
}

/** A thread's pull requests of one state. */
export type PullGroup = { readonly state: PullState["state"]; readonly pulls: readonly ThreadPull[] };

const PULL_STATES: readonly PullState["state"][] = ["open", "draft", "closed", "merged", "unknown"];

/** How many pull requests of one state show each by its number; more show as a count. */
const PULLS_NAMED = 2;

/** `pulls` by state, what is open first: a group of its own for each that shows by its number. */
export function pullGroups(pulls: readonly ThreadPull[]): readonly PullGroup[] {
	return PULL_STATES.flatMap((state): PullGroup[] => {
		const those = pulls.filter(({ is }) => (is?.state ?? "unknown") === state);
		if (those.length === 0) return [];
		return those.length <= PULLS_NAMED ? those.map((pull) => ({ state, pulls: [pull] })) : [{ state, pulls: those }];
	});
}
