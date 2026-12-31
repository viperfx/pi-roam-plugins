// The pure shaping of a project's board tasks for the live Board pane (PR3), kept here so it unit-tests without a
// server, SQLite, or a live board: map a board task to the slim row the pane draws, decide which of this session's
// delegations a task is, and bucket a project's tasks into the three groups the pane shows (Ready / Claimed / Done).
// The pane polls the server's `listProjectTasks`, which returns already-mapped rows; the server reuses `toProjectRow`
// so the same mapping is exercised by the view tests.

/** The longest a result/reason snippet the pane shows may be (characters); longer text is cut and gets an ellipsis. */
export const SNIPPET_MAX = 200;

/** The task-view fields `toProjectRow` reads: the subset of a board task the pane needs (`BoardClient`'s `BoardTask`). */
export interface BoardTaskView {
	readonly id: string;
	readonly channel: string;
	readonly text: string;
	readonly state: string;
	readonly labels: Readonly<Record<string, string>>;
	readonly result: string | null;
	readonly reason: string | null;
	readonly createdAt: string;
	/** The task creator's board actor (e.g. `local:user:viperfx+pi/<session>`), `""` when absent. */
	readonly creator: string;
	/** When the current claim's lease expires (ISO), `null` when the task is unclaimed or the board doesn't report it. */
	readonly claimUntil: string | null;
}

/** One task as the Board pane draws it: the slim, wire-shaped row `listProjectTasks` returns. */
export interface ProjectTaskRow {
	readonly id: string;
	readonly channel: string;
	readonly text: string;
	readonly state: string;
	/** The target bot from the `bot=` label, `null` when none. */
	readonly bot: string | null;
	/** The claim lease expiry (ISO) for a claimed task, else `null`. */
	readonly claimUntil: string | null;
	/** A short, whitespace-collapsed snippet of the result (completed) or reason (failed); `null` while non-terminal. */
	readonly resultSnippet: string | null;
	readonly createdAt: string;
	/** Whether THIS session delegated the task (its board profile created it). */
	readonly isMine: boolean;
}

/** The live, project-scoped board the pane shows: the resolved channel, the project name (or `null`), and its tasks. */
export interface ProjectTasksResult {
	readonly channel: string;
	readonly project: string | null;
	readonly tasks: readonly ProjectTaskRow[];
}

/** The three buckets the pane groups tasks into. */
export type TaskGroup = "ready" | "claimed" | "done";

/** The task states the board reports as terminal (an outcome has landed). */
const TERMINAL_STATES = new Set(["completed", "done", "failed", "cancelled", "canceled"]);

/** Collapses runs of whitespace to single spaces and trims; returns `""` for blank input. */
function squish(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** A short snippet of `text`: whitespace-collapsed and cut to `SNIPPET_MAX` with an ellipsis; `null` when blank. */
export function snippet(text: string | null | undefined): string | null {
	const clean = squish(text ?? "");
	if (clean === "") return null;
	return clean.length > SNIPPET_MAX ? `${clean.slice(0, SNIPPET_MAX).trimEnd()}…` : clean;
}

/** Which bucket a task state falls in: `claimed`, a terminal state -> `done`, else `ready` (open/queued). */
export function groupOf(state: string): TaskGroup {
	const s = state.toLowerCase();
	if (s === "claimed") return "claimed";
	if (TERMINAL_STATES.has(s)) return "done";
	return "ready";
}

/** Whether a task state is terminal (its outcome has landed). */
export function isTerminal(state: string): boolean {
	return TERMINAL_STATES.has(state.toLowerCase());
}

/**
 * Maps a board task to the slim row the pane draws. `myProfile` is this session's board profile (`<prefix>/<session>`):
 * a task is "mine" when its creator actor carries that profile. The snippet is the result for a completed task, the
 * reason for a failed one, else nothing (a running/queued task has no outcome yet).
 */
export function toProjectRow(task: BoardTaskView, myProfile: string): ProjectTaskRow {
	const terminal = isTerminal(task.state);
	const outcome = terminal ? (task.result ?? task.reason) : null;
	const profile = myProfile.trim();
	return {
		id: task.id,
		channel: task.channel,
		text: task.text,
		state: task.state,
		bot: task.labels.bot ?? null,
		claimUntil: task.claimUntil,
		resultSnippet: snippet(outcome),
		createdAt: task.createdAt,
		isMine: profile !== "" && task.creator !== "" && task.creator.includes(profile),
	};
}

/**
 * A compact human duration for a non-negative millisecond span, as the pane shows an age or a remaining lease:
 * `"just now"` under a minute, else the largest whole unit of minutes/hours/days (`"5m"`, `"2h"`, `"3d"`). A negative
 * span clamps to `0`.
 */
export function formatDuration(ms: number): string {
	const clamped = Math.max(0, ms);
	const minutes = Math.floor(clamped / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

/** Parses an ISO timestamp to epoch ms; `0` when it is missing or unparseable (so sorting never throws). */
function timeOf(iso: string): number {
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Buckets a project's tasks into the three groups the pane shows. Ready is oldest-first (the longest-waiting task at
 * the top of the queue); Claimed and Done are newest-first (the most recent work first). Sorting is stable on the
 * input order for equal timestamps.
 */
export function groupProjectTasks(rows: readonly ProjectTaskRow[]): {
	readonly ready: readonly ProjectTaskRow[];
	readonly claimed: readonly ProjectTaskRow[];
	readonly done: readonly ProjectTaskRow[];
} {
	const ready: ProjectTaskRow[] = [];
	const claimed: ProjectTaskRow[] = [];
	const done: ProjectTaskRow[] = [];
	for (const row of rows) {
		const group = groupOf(row.state);
		if (group === "claimed") claimed.push(row);
		else if (group === "done") done.push(row);
		else ready.push(row);
	}
	ready.sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt));
	claimed.sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
	done.sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
	return { ready, claimed, done };
}
