// The owner-scoped board store (one SQLite file under the Pi data dir): the synced owner config, the board task ->
// origin session map (so a completion can be delivered back to the session that delegated it), the claims this plugin
// holds (so complete/fail can be fenced without the agent ever handling the claim token), the doorbell cursor, and the
// last deliver-back error. Pure persistence, unit-tested directly against a temp file.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type BoardConfig, DEFAULT_BOARD_CONFIG } from "./contract.ts";
import type { TrackedTask } from "./src/deliver.ts";

interface TrackedRow {
	readonly task_id: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
	readonly delivered_at_ms: number | null;
}

interface ClaimRow {
	readonly epoch: number;
	readonly token: string;
	readonly until: string;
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
				delivered_at_ms INTEGER,
				follow_up_open INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS idx_board_tasks_delivered ON board_tasks (delivered_at_ms);
			CREATE TABLE IF NOT EXISTS board_claims (
				task_id TEXT PRIMARY KEY,
				epoch INTEGER NOT NULL,
				token TEXT NOT NULL,
				until TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS board_forwarded_replies (
				task_id TEXT NOT NULL,
				reply_id TEXT NOT NULL,
				forwarded_at_ms INTEGER NOT NULL,
				PRIMARY KEY (task_id, reply_id)
			);
		`);
		// Migration for stores created before follow-up tracking: add the column if an older schema lacks it.
		const cols = this.#db.prepare("PRAGMA table_info(board_tasks)").all() as unknown as { name: string }[];
		if (!cols.some((c) => c.name === "follow_up_open")) {
			this.#db.exec("ALTER TABLE board_tasks ADD COLUMN follow_up_open INTEGER NOT NULL DEFAULT 0");
		}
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

	/** The doorbell cursor to resume the inbox long-poll from; `undefined` means from now. */
	cursor(): string | undefined {
		return this.#getMeta("cursor");
	}

	setCursor(cursor: string): void {
		this.#setMeta("cursor", cursor);
	}

	/** The last deliver-back loop error, surfaced in status; `null` when healthy. */
	lastError(): string | null {
		return this.#getMeta("last_error") ?? null;
	}

	setLastError(message: string | null): void {
		if (message) this.#setMeta("last_error", message.slice(0, 1000));
		else this.#db.prepare("DELETE FROM board_meta WHERE key = ?").run("last_error");
	}

	/** Records a delegated task so its completion can be delivered back to `session` (idempotent on task id). */
	trackTask(args: {
		readonly taskId: string;
		readonly session: string;
		readonly bot: string | null;
		readonly text: string;
		readonly channel: string;
		readonly nowMs: number;
	}): void {
		this.#db
			.prepare(
				"INSERT INTO board_tasks (task_id, session, bot, text, channel, created_at_ms) VALUES (?, ?, ?, ?, ?, ?) " +
					"ON CONFLICT(task_id) DO UPDATE SET session = excluded.session, bot = excluded.bot, text = excluded.text",
			)
			.run(args.taskId, args.session, args.bot, args.text, args.channel, args.nowMs);
	}

	/**
	 * Tasks the deliver-back loop still watches, oldest first: those not yet delivered, plus already-delivered tasks
	 * re-opened for a follow-up (`follow_up_open = 1`, set by `reopenTask`). Each row carries `delivered` so the loop
	 * knows a re-opened terminal task's result was already sent and only its NEW bot replies should be forwarded.
	 */
	undeliveredTasks(): TrackedTask[] {
		const rows = this.#db
			.prepare(
				"SELECT task_id, session, bot, text, delivered_at_ms FROM board_tasks " +
					"WHERE delivered_at_ms IS NULL OR follow_up_open = 1 ORDER BY created_at_ms ASC",
			)
			.all() as unknown as TrackedRow[];
		return rows.map((r) => ({
			taskId: r.task_id,
			session: r.session,
			bot: r.bot,
			text: r.text,
			delivered: r.delivered_at_ms != null,
		}));
	}

	/** A tracked (delegated) task's stored mapping by id, or `undefined` if this plugin never delegated it. */
	trackedTaskById(taskId: string): TrackedTask | undefined {
		const row = this.#db
			.prepare("SELECT task_id, session, bot, text, delivered_at_ms FROM board_tasks WHERE task_id = ?")
			.get(taskId) as TrackedRow | undefined;
		return row
			? {
					taskId: row.task_id,
					session: row.session,
					bot: row.bot,
					text: row.text,
					delivered: row.delivered_at_ms != null,
				}
			: undefined;
	}

	/**
	 * Re-opens a tracked task for follow-up: flags it so `undeliveredTasks` surfaces it again even after its result was
	 * delivered, so the deliver-back loop resumes forwarding the bot's NEW replies on it. Idempotent; the forwarded-reply
	 * dedup set is left untouched, so replies already handled (incl. those seen at completion) are never re-forwarded.
	 * Returns whether a tracked task matched. Does NOT clear `delivered_at_ms`, so the result is not re-delivered.
	 */
	reopenTask(taskId: string): boolean {
		const info = this.#db.prepare("UPDATE board_tasks SET follow_up_open = 1 WHERE task_id = ?").run(taskId);
		return info.changes > 0;
	}

	/** Marks a tracked task's result delivered back to its origin session. */
	markDelivered(taskId: string, nowMs: number): void {
		this.#db
			.prepare("UPDATE board_tasks SET delivered_at_ms = ? WHERE task_id = ? AND delivered_at_ms IS NULL")
			.run(nowMs, taskId);
	}

	/** Count of tasks still awaiting their result. */
	trackedCount(): number {
		const row = this.#db.prepare("SELECT COUNT(*) AS cnt FROM board_tasks WHERE delivered_at_ms IS NULL").get() as {
			cnt: number;
		};
		return row.cnt;
	}

	/** Count of tasks whose result has been delivered back. */
	deliveredCount(): number {
		const row = this.#db
			.prepare("SELECT COUNT(*) AS cnt FROM board_tasks WHERE delivered_at_ms IS NOT NULL")
			.get() as {
			cnt: number;
		};
		return row.cnt;
	}

	/** Stores the claim fence this plugin holds for a task (so complete/fail never expose the token to the agent). */
	saveClaim(taskId: string, claim: { epoch: number; token: string; until: string }): void {
		this.#db
			.prepare(
				"INSERT INTO board_claims (task_id, epoch, token, until) VALUES (?, ?, ?, ?) " +
					"ON CONFLICT(task_id) DO UPDATE SET epoch = excluded.epoch, token = excluded.token, until = excluded.until",
			)
			.run(taskId, claim.epoch, claim.token, claim.until);
	}

	/** The claim fence held for a task, or `undefined` if none (not claimed through this plugin). */
	getClaim(taskId: string): { epoch: number; token: string; until: string } | undefined {
		const row = this.#db.prepare("SELECT epoch, token, until FROM board_claims WHERE task_id = ?").get(taskId) as
			| ClaimRow
			| undefined;
		return row ? { epoch: row.epoch, token: row.token, until: row.until } : undefined;
	}

	/** The reply ids already forwarded (or marked handled at terminal) for a task — the deliver-back dedup set. */
	forwardedReplyIds(taskId: string): string[] {
		const rows = this.#db
			.prepare("SELECT reply_id FROM board_forwarded_replies WHERE task_id = ?")
			.all(taskId) as unknown as { reply_id: string }[];
		return rows.map((r) => r.reply_id);
	}

	/** Records a reply as handled (forwarded as progress, or skipped as the creator's own); idempotent per (task, reply). */
	markReplyForwarded(taskId: string, replyId: string, nowMs: number): void {
		this.#db
			.prepare(
				"INSERT INTO board_forwarded_replies (task_id, reply_id, forwarded_at_ms) VALUES (?, ?, ?) " +
					"ON CONFLICT(task_id, reply_id) DO NOTHING",
			)
			.run(taskId, replyId, nowMs);
	}

	/** Marks every given reply id handled for a task in one pass (used at terminal to suppress double-delivery). */
	markRepliesForwarded(taskId: string, replyIds: readonly string[], nowMs: number): void {
		for (const replyId of replyIds) this.markReplyForwarded(taskId, replyId, nowMs);
	}
}
