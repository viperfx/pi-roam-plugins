// The owner-scoped board store (one SQLite file under the Pi data dir): the synced owner config, the monotonic task-id
// counter, and the delegated-task rows. Each task row maps a minted task id to its origin session (so the bot's result
// can be delivered back to the session that delegated it), its bot / text / channel, the single-use native-callback
// nonce, the returned outcome (state + text), the delivered-at marker, and the durable-document id. The plugin is the
// SOLE task store — there is no external board. Pure persistence, unit-tested directly against a temp file.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type BoardConfig, DEFAULT_BOARD_CONFIG } from "./contract.ts";

/** A delegated task's core mapping (origin session, bot, text), for the reply ownership guard. */
export interface TrackedTask {
	readonly taskId: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
}

/**
 * A pending task the watchdog may time out: its id, origin session, bot, text, channel, current round nonce, and when
 * the current round was last (re)woken. The watchdog measures the timeout from `wakedAtMs`, so a `reply_to_task`
 * re-wake restarts the clock.
 */
export interface TimeoutCandidate {
	readonly taskId: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
	readonly channel: string;
	readonly nonce: string | null;
	readonly wakedAtMs: number;
}

/**
 * A task's terminal outcome as `delegate_and_wait` reads it: the raw stored state (a watchdog `timeout` kept distinct
 * from a bot-reported `failed`) and its result/reason text. `null` while the task is still pending.
 */
export interface TerminalOutcome {
	readonly state: "completed" | "failed" | "timeout";
	/** The result text (completed) or the reason text (failed/timeout). */
	readonly text: string;
}

/** A tracked task's native-callback fields: the origin session, its stored channel, and the nonce and its used flag. */
export interface NativeTask {
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
	readonly channel: string;
	/** The single-use native-callback nonce issued for this task's current round, or `null` when none was issued. */
	readonly nonce: string | null;
	/** Whether the nonce has already been consumed by a successful native callback. */
	readonly used: boolean;
	/** Whether this task's result has been delivered back to its origin session. */
	readonly delivered: boolean;
}

/** A stored task as the Board pane / `list`/`get` tools read it: the slim row with its current state and outcome. */
export interface StoredTask {
	readonly id: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
	readonly channel: string;
	/** `pending` (no result yet), `completed`, or `failed`. */
	readonly state: "pending" | "completed" | "failed";
	/** The returned result (completed) or error (failed) text, `null` while pending. */
	readonly result: string | null;
	/** The creation time, ISO 8601 (UTC). */
	readonly createdAt: string;
	/** The durable Roam document saved for a completed result, `null` when none exists yet. */
	readonly docId: string | null;
	/** The workspace that document lives in (paired with `docId` so the pane can link to it), `null` when none. */
	readonly docWorkspace: string | null;
}

interface TaskRow {
	readonly task_id: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
	readonly channel: string;
	readonly created_at_ms: number;
	readonly result_state: string | null;
	readonly result_text: string | null;
	readonly doc_id: string | null;
	readonly doc_workspace: string | null;
}

interface NativeRow {
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
	readonly channel: string;
	readonly native_nonce: string | null;
	readonly native_nonce_used: number;
	readonly delivered_at_ms: number | null;
}

function toStored(row: TaskRow): StoredTask {
	// A watchdog timeout is stored as a distinct `'timeout'` state (auditable apart from a bot-reported failure) but is
	// surfaced to the tools / pane as a `failed` outcome, so the slim view's three-state union stays unchanged.
	const state: StoredTask["state"] =
		row.result_state === "completed"
			? "completed"
			: row.result_state === "failed" || row.result_state === "timeout"
				? "failed"
				: "pending";
	return {
		id: row.task_id,
		session: row.session,
		bot: row.bot,
		text: row.text,
		channel: row.channel,
		state,
		result: state === "pending" ? null : (row.result_text ?? null),
		createdAt: new Date(row.created_at_ms).toISOString(),
		docId: row.doc_id ?? null,
		docWorkspace: row.doc_workspace ?? null,
	};
}

export class BoardStore {
	readonly #db: DatabaseSync;

	constructor(dbPath: string) {
		// SQLite cannot create intermediate directories; ensure the data folder exists before opening.
		mkdirSync(dirname(dbPath), { recursive: true });
		this.#db = new DatabaseSync(dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL");
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS board_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS board_tasks (
				task_id TEXT PRIMARY KEY,
				session TEXT NOT NULL,
				bot TEXT,
				text TEXT NOT NULL,
				channel TEXT NOT NULL,
				created_at_ms INTEGER NOT NULL,
				waked_at_ms INTEGER,
				delivered_at_ms INTEGER,
				dismissed_at_ms INTEGER,
				doc_id TEXT,
				doc_workspace TEXT,
				native_nonce TEXT,
				native_nonce_used INTEGER NOT NULL DEFAULT 0,
				inline_wait INTEGER NOT NULL DEFAULT 0,
				result_state TEXT,
				result_text TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_board_tasks_channel ON board_tasks (channel);
		`);
		// Migrations for stores created before a column existed: add any the current schema has but an older file lacks.
		const cols = this.#db.prepare("PRAGMA table_info(board_tasks)").all() as unknown as { name: string }[];
		const has = (name: string) => cols.some((c) => c.name === name);
		if (!has("doc_id")) this.#db.exec("ALTER TABLE board_tasks ADD COLUMN doc_id TEXT");
		if (!has("doc_workspace")) this.#db.exec("ALTER TABLE board_tasks ADD COLUMN doc_workspace TEXT");
		if (!has("dismissed_at_ms")) this.#db.exec("ALTER TABLE board_tasks ADD COLUMN dismissed_at_ms INTEGER");
		if (!has("waked_at_ms")) {
			// The watchdog measures the timeout from the last (re)wake; backfill older rows from their creation time.
			this.#db.exec("ALTER TABLE board_tasks ADD COLUMN waked_at_ms INTEGER");
			this.#db.exec("UPDATE board_tasks SET waked_at_ms = created_at_ms WHERE waked_at_ms IS NULL");
		}
		if (!has("native_nonce")) this.#db.exec("ALTER TABLE board_tasks ADD COLUMN native_nonce TEXT");
		if (!has("native_nonce_used")) {
			this.#db.exec("ALTER TABLE board_tasks ADD COLUMN native_nonce_used INTEGER NOT NULL DEFAULT 0");
		}
		// Added for `delegate_and_wait`: marks a task the synchronous primitive is blocking on, so the result route
		// records (and saves the doc for) its outcome WITHOUT also pushing an async in-session message — the inline return
		// is the sole delivery, and a grid agent that has moved on is not re-woken.
		if (!has("inline_wait")) {
			this.#db.exec("ALTER TABLE board_tasks ADD COLUMN inline_wait INTEGER NOT NULL DEFAULT 0");
		}
		// Added for the native-only outcome store: the returned result's state and its text.
		if (!has("result_state")) this.#db.exec("ALTER TABLE board_tasks ADD COLUMN result_state TEXT");
		if (!has("result_text")) this.#db.exec("ALTER TABLE board_tasks ADD COLUMN result_text TEXT");
	}

	close(): void {
		this.#db.close();
	}

	#getMeta(key: string): string | undefined {
		const row = this.#db.prepare("SELECT value FROM board_meta WHERE key = ?").get(key) as
			| { value: string }
			| undefined;
		return row?.value;
	}

	#setMeta(key: string, value: string): void {
		this.#db
			.prepare("INSERT INTO board_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?")
			.run(key, value, value);
	}

	/** The synced owner config, or the off-by-default default until set. */
	config(): BoardConfig {
		const raw = this.#getMeta("config_json");
		if (!raw) return DEFAULT_BOARD_CONFIG;
		try {
			return { ...DEFAULT_BOARD_CONFIG, ...(JSON.parse(raw) as Partial<BoardConfig>) };
		} catch {
			return DEFAULT_BOARD_CONFIG;
		}
	}

	setConfig(config: BoardConfig): void {
		this.#setMeta("config_json", JSON.stringify(config));
	}

	/**
	 * Mints the next task id: a monotonic counter persisted in `board_meta`, returned as a short decimal string. The
	 * plugin owns the id space (there is no external board assigning ids), so the counter is the single source. Unique
	 * across restarts (persisted) and never reused.
	 */
	nextTaskId(): string {
		const current = Number.parseInt(this.#getMeta("task_counter") ?? "0", 10) || 0;
		const next = current + 1;
		this.#setMeta("task_counter", String(next));
		return String(next);
	}

	/** Inserts a freshly-delegated task with its single-use nonce (the task must not already exist). */
	insertTask(args: {
		readonly taskId: string;
		readonly session: string;
		readonly bot: string | null;
		readonly text: string;
		readonly channel: string;
		readonly nonce: string;
		readonly nowMs: number;
	}): void {
		this.#db
			.prepare(
				"INSERT INTO board_tasks (task_id, session, bot, text, channel, created_at_ms, waked_at_ms, native_nonce, native_nonce_used) " +
					"VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
			)
			.run(args.taskId, args.session, args.bot, args.text, args.channel, args.nowMs, args.nowMs, args.nonce);
	}

	/**
	 * Issues (or replaces) the single-use native-callback nonce for a tracked task, clearing any used flag. Used on a
	 * follow-up re-wake (`reply_to_task`) to start a fresh delivery round. A no-op for an unknown task.
	 */
	setNativeNonce(taskId: string, nonce: string): void {
		this.#db
			.prepare("UPDATE board_tasks SET native_nonce = ?, native_nonce_used = 0 WHERE task_id = ?")
			.run(nonce, taskId);
	}

	/**
	 * The native-callback view of a tracked task (origin session, channel, the issued nonce and whether it was used),
	 * or `undefined` when this plugin never delegated it. Used by the `/result/:taskId` route to validate a callback.
	 */
	nativeTaskById(taskId: string): NativeTask | undefined {
		const row = this.#db
			.prepare(
				"SELECT session, bot, text, channel, native_nonce, native_nonce_used, delivered_at_ms " +
					"FROM board_tasks WHERE task_id = ?",
			)
			.get(taskId) as NativeRow | undefined;
		return row
			? {
					session: row.session,
					bot: row.bot,
					text: row.text,
					channel: row.channel,
					nonce: row.native_nonce,
					used: row.native_nonce_used !== 0,
					delivered: row.delivered_at_ms != null,
				}
			: undefined;
	}

	/**
	 * Atomically consumes a task's native-callback nonce: marks it used only if it was not already used, and reports
	 * whether this call consumed it. Single-use: a second call (a replayed/duplicated callback) returns `false`. Call
	 * only after the nonce value has been validated (constant-time) in JS.
	 */
	consumeNativeNonce(taskId: string): boolean {
		const info = this.#db
			.prepare("UPDATE board_tasks SET native_nonce_used = 1 WHERE task_id = ? AND native_nonce_used = 0")
			.run(taskId);
		return info.changes > 0;
	}

	/**
	 * Marks a task as one the synchronous `delegate_and_wait` primitive is blocking on (idempotent; a no-op for an
	 * unknown task). The result route reads this to deliver the outcome inline only (record + doc, no async in-session
	 * send), so a grid agent that has already returned is not re-woken by a late push.
	 */
	markInlineWait(taskId: string): void {
		this.#db.prepare("UPDATE board_tasks SET inline_wait = 1 WHERE task_id = ?").run(taskId);
	}

	/** Whether a task is an inline-wait task (the result route suppresses the async in-session send for it). */
	isInlineWait(taskId: string): boolean {
		const row = this.#db.prepare("SELECT inline_wait FROM board_tasks WHERE task_id = ?").get(taskId) as
			| { inline_wait: number }
			| undefined;
		return row?.inline_wait === 1;
	}

	/**
	 * A task's terminal outcome (the raw stored state kept distinct — `timeout` apart from a bot-reported `failed` —
	 * plus its result/reason text), or `null` while the task is still pending. Used by `delegate_and_wait` to read the
	 * final state when its waiter resolves or its timer fires (the store is the source of truth against any race).
	 */
	terminalOutcome(taskId: string): TerminalOutcome | null {
		const row = this.#db.prepare("SELECT result_state, result_text FROM board_tasks WHERE task_id = ?").get(taskId) as
			| { result_state: string | null; result_text: string | null }
			| undefined;
		if (!row || row.result_state == null) return null;
		const state: TerminalOutcome["state"] =
			row.result_state === "completed" ? "completed" : row.result_state === "timeout" ? "timeout" : "failed";
		return { state, text: row.result_text ?? "" };
	}

	/** Records a task's returned outcome (state + text) and marks it delivered back to its origin session. */
	recordResult(taskId: string, state: "completed" | "failed", resultText: string, nowMs: number): void {
		this.#db
			.prepare("UPDATE board_tasks SET result_state = ?, result_text = ?, delivered_at_ms = ? WHERE task_id = ?")
			.run(state, resultText, nowMs, taskId);
	}

	/**
	 * Re-opens a tracked task for a follow-up round: clears its outcome and delivered marker so the pane shows it
	 * pending again until the bot returns a fresh result. The caller then issues a new nonce (`setNativeNonce`). Returns
	 * whether a tracked task matched.
	 */
	reopenTask(taskId: string, nowMs: number = Date.now()): boolean {
		// Also restart the watchdog clock (`waked_at_ms`): a follow-up re-wake begins a fresh round, so the task should
		// get the full timeout again rather than be timed out immediately off its original creation time.
		// Also clear `inline_wait`: a follow-up (`reply_to_task`) is an ASYNC round — its result is delivered in-session
		// as normal — even when the original delegation was a synchronous `delegate_and_wait` that has long returned.
		const info = this.#db
			.prepare(
				"UPDATE board_tasks SET result_state = NULL, result_text = NULL, delivered_at_ms = NULL, inline_wait = 0, waked_at_ms = ? WHERE task_id = ?",
			)
			.run(nowMs, taskId);
		return info.changes > 0;
	}

	/**
	 * The pending tasks the watchdog may time out: those with no outcome yet, not delivered, not dismissed. Ordered
	 * oldest-round-first. The caller filters by age (`wakedAtMs`) against the configured timeout.
	 */
	timeoutCandidates(): TimeoutCandidate[] {
		const rows = this.#db
			.prepare(
				"SELECT task_id, session, bot, text, channel, native_nonce, waked_at_ms, created_at_ms " +
					"FROM board_tasks WHERE result_state IS NULL AND delivered_at_ms IS NULL AND dismissed_at_ms IS NULL " +
					"ORDER BY waked_at_ms ASC",
			)
			.all() as unknown as {
			readonly task_id: string;
			readonly session: string;
			readonly bot: string | null;
			readonly text: string;
			readonly channel: string;
			readonly native_nonce: string | null;
			readonly waked_at_ms: number | null;
			readonly created_at_ms: number;
		}[];
		return rows.map((row) => ({
			taskId: row.task_id,
			session: row.session,
			bot: row.bot,
			text: row.text,
			channel: row.channel,
			nonce: row.native_nonce,
			wakedAtMs: row.waked_at_ms ?? row.created_at_ms,
		}));
	}

	/**
	 * Marks a still-pending task timed out: sets `result_state = 'timeout'` with the reason text and stamps
	 * `delivered_at_ms`. Idempotent and race-safe — the WHERE clause only touches a task with no outcome that is not
	 * dismissed, so a task that already completed/failed/timed-out/was-dismissed is untouched. Returns whether THIS call
	 * claimed the timeout (so the caller sends the in-session notice exactly once). A distinct `'timeout'` state keeps
	 * timeouts auditable apart from bot-reported failures; the slim view surfaces it as a failed outcome.
	 */
	recordTimeout(taskId: string, reason: string, nowMs: number): boolean {
		const info = this.#db
			.prepare(
				"UPDATE board_tasks SET result_state = 'timeout', result_text = ?, delivered_at_ms = ? " +
					"WHERE task_id = ? AND result_state IS NULL AND dismissed_at_ms IS NULL",
			)
			.run(reason, nowMs, taskId);
		return Number(info.changes) > 0;
	}

	/** A tracked (delegated) task's core mapping by id, or `undefined` if this plugin never delegated it. */
	trackedTaskById(taskId: string): TrackedTask | undefined {
		const row = this.#db
			.prepare("SELECT task_id, session, bot, text FROM board_tasks WHERE task_id = ?")
			.get(taskId) as { task_id: string; session: string; bot: string | null; text: string } | undefined;
		return row ? { taskId: row.task_id, session: row.session, bot: row.bot, text: row.text } : undefined;
	}

	/** One stored task by id (the slim view), or `undefined` when unknown. */
	taskById(taskId: string): StoredTask | undefined {
		const row = this.#db
			.prepare(
				"SELECT task_id, session, bot, text, channel, created_at_ms, result_state, result_text, doc_id, doc_workspace " +
					"FROM board_tasks WHERE task_id = ?",
			)
			.get(taskId) as TaskRow | undefined;
		return row ? toStored(row) : undefined;
	}

	/** Every NON-dismissed stored task in a channel, oldest first (the view re-sorts per group). */
	tasksInChannel(channel: string): StoredTask[] {
		const rows = this.#db
			.prepare(
				"SELECT task_id, session, bot, text, channel, created_at_ms, result_state, result_text, doc_id, doc_workspace " +
					"FROM board_tasks WHERE channel = ? AND dismissed_at_ms IS NULL ORDER BY created_at_ms ASC",
			)
			.all(channel) as unknown as TaskRow[];
		return rows.map(toStored);
	}

	/** The channel a task is stored under, or `null` when the task is unknown (used to refresh the right snapshot). */
	channelOf(taskId: string): string | null {
		const row = this.#db.prepare("SELECT channel FROM board_tasks WHERE task_id = ?").get(taskId) as
			| { channel: string }
			| undefined;
		return row?.channel ?? null;
	}

	/**
	 * Archives a task (hides it from the board) by stamping `dismissed_at_ms`, keeping the row for history. Idempotent:
	 * a task already dismissed (or unknown) is not re-stamped. Returns `true` only when a row was newly archived.
	 */
	dismiss(taskId: string, atMs: number = Date.now()): boolean {
		const info = this.#db
			.prepare("UPDATE board_tasks SET dismissed_at_ms = ? WHERE task_id = ? AND dismissed_at_ms IS NULL")
			.run(atMs, taskId);
		return Number(info.changes) > 0;
	}

	/** The id of the durable document created for a task, or `null` when none exists yet (idempotency key). */
	docIdFor(taskId: string): string | null {
		const row = this.#db.prepare("SELECT doc_id FROM board_tasks WHERE task_id = ?").get(taskId) as
			| { doc_id: string | null }
			| undefined;
		return row?.doc_id ?? null;
	}

	/** Records the durable document created for a task (its id and the workspace it lives in); idempotent on the task id. */
	recordDoc(taskId: string, docId: string, docWorkspace: string | null = null): void {
		this.#db
			.prepare("UPDATE board_tasks SET doc_id = ?, doc_workspace = ? WHERE task_id = ?")
			.run(docId, docWorkspace, taskId);
	}

	/** Count of tasks whose result was saved as a durable document. */
	docCount(): number {
		const row = this.#db.prepare("SELECT COUNT(*) AS cnt FROM board_tasks WHERE doc_id IS NOT NULL").get() as {
			cnt: number;
		};
		return row.cnt;
	}

	/** Count of tasks still awaiting their result (pending). */
	trackedCount(): number {
		const row = this.#db.prepare("SELECT COUNT(*) AS cnt FROM board_tasks WHERE result_state IS NULL").get() as {
			cnt: number;
		};
		return row.cnt;
	}

	/** Count of tasks whose result has been delivered back. */
	deliveredCount(): number {
		const row = this.#db
			.prepare("SELECT COUNT(*) AS cnt FROM board_tasks WHERE delivered_at_ms IS NOT NULL")
			.get() as { cnt: number };
		return row.cnt;
	}
}
