// The pure shaping of a project's stored tasks for the live Board pane, kept here so it unit-tests without a server or
// SQLite: map a stored task to the slim row the pane draws, decide which of this session's delegations a task is, and
// bucket a project's tasks into the groups the pane shows. The pane reads the server's `listProjectTasks` (store
// backed), which returns already-mapped rows; the server reuses `toProjectRow` so the same mapping is exercised here.

/** The longest a result/reason snippet the pane shows may be (characters); longer text is cut and gets an ellipsis. */
export const SNIPPET_MAX = 200;

/** The task-view fields `toProjectRow` reads: the subset of a stored (native) task the pane needs. */
export interface StoredTaskView {
	readonly id: string;
	readonly channel: string;
	readonly text: string;
	/** `pending` (no result yet), `completed`, or `failed`. */
	readonly state: string;
	/** The target bot, `null` when none. */
	readonly bot: string | null;
	/** The returned result (completed) or error (failed) text, `null` while still pending. */
	readonly result: string | null;
	readonly createdAt: string;
	/** The session that delegated the task (its id), used to decide `isMine`. */
	readonly session: string;
	/** The durable Roam document created for a completed result, `null`/absent when none exists yet. */
	readonly docId?: string | null;
	/** The workspace that document lives in (so the pane can link to it), `null`/absent when none. */
	readonly docWorkspace?: string | null;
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
	/** The durable Roam document saved for a completed result, `null` when none: the pane links to it. */
	readonly docId: string | null;
	/** The workspace that document lives in (with `docId`, the pane builds a link target), `null` when none. */
	readonly docWorkspace: string | null;
}

/** The live, project-scoped board the pane shows: the resolved channel, the project name (or `null`), and its tasks. */
export interface ProjectTasksResult {
	readonly channel: string;
	readonly project: string | null;
	readonly tasks: readonly ProjectTaskRow[];
}

/** The three buckets the pane groups tasks into: awaiting a result, completed with one, or failed. */
export type TaskGroup = "pending" | "completed" | "failed";

/** The task states that are terminal (an outcome has landed). `pending` is the only non-terminal native state. */
const TERMINAL_STATES = new Set(["completed", "done", "failed", "cancelled", "canceled"]);

/** The terminal states that count as a FAILURE (the rest of the terminal states are a success). */
const FAILED_STATES = new Set(["failed", "cancelled", "canceled"]);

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

/** Which bucket a task state falls in: a failure -> `failed`, another terminal state -> `completed`, else `pending`. */
export function groupOf(state: string): TaskGroup {
	const s = state.toLowerCase();
	if (FAILED_STATES.has(s)) return "failed";
	if (TERMINAL_STATES.has(s)) return "completed";
	return "pending";
}

/** Whether a task state is terminal (its outcome has landed). */
export function isTerminal(state: string): boolean {
	return TERMINAL_STATES.has(state.toLowerCase());
}

/**
 * Maps a stored task to the slim row the pane draws. `mySession` is the session viewing the board: a task is "mine"
 * when this session delegated it. The snippet is the result/error text once the task is terminal, else nothing (a
 * pending task has no outcome yet).
 */
export function toProjectRow(task: StoredTaskView, mySession: string): ProjectTaskRow {
	const terminal = isTerminal(task.state);
	const session = mySession.trim();
	return {
		id: task.id,
		channel: task.channel,
		text: task.text,
		state: task.state,
		bot: task.bot,
		claimUntil: null,
		resultSnippet: terminal ? snippet(task.result) : null,
		createdAt: task.createdAt,
		isMine: session !== "" && task.session !== "" && task.session === session,
		docId: task.docId ?? null,
		docWorkspace: task.docWorkspace ?? null,
	};
}

/** Default age (hours) after which an un-answered pending task is shown as "stale"; `0` turns the cue off. */
export const DEFAULT_STALE_HOURS = 24;

/**
 * Whether a pending task has waited long enough to be flagged "stale" — the board is push-only, so a one-off task that
 * a bot never answers sits in Pending forever. A non-pending task is never stale; `staleHours <= 0` turns the cue off.
 * `nowMs` is the current epoch ms; the task's age is measured from its `createdAt`.
 */
export function isStalePending(row: ProjectTaskRow, nowMs: number, staleHours: number): boolean {
	if (groupOf(row.state) !== "pending" || staleHours <= 0) return false;
	const created = timeOf(row.createdAt);
	if (created === 0) return false;
	return nowMs - created >= staleHours * 3_600_000;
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
 * Buckets a project's tasks into the three groups the pane shows — Pending (awaiting a result), Completed, Failed —
 * each NEWEST-FIRST, so the most recent work in every state sits at the top (the owner asked for newest-first after a
 * long-waiting queue proved hard to scan). Sorting is stable on the input order for equal timestamps.
 */
export function groupProjectTasks(rows: readonly ProjectTaskRow[]): {
	readonly pending: readonly ProjectTaskRow[];
	readonly completed: readonly ProjectTaskRow[];
	readonly failed: readonly ProjectTaskRow[];
} {
	const pending: ProjectTaskRow[] = [];
	const completed: ProjectTaskRow[] = [];
	const failed: ProjectTaskRow[] = [];
	for (const row of rows) {
		const group = groupOf(row.state);
		if (group === "failed") failed.push(row);
		else if (group === "completed") completed.push(row);
		else pending.push(row);
	}
	const newestFirst = (a: ProjectTaskRow, b: ProjectTaskRow) => timeOf(b.createdAt) - timeOf(a.createdAt);
	pending.sort(newestFirst);
	completed.sort(newestFirst);
	failed.sort(newestFirst);
	return { pending, completed, failed };
}
