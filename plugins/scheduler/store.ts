// Versioned SQLite WAL store for `rcarmo.scheduler` with atomic lease/fence claims,
// persisted global defaults (`SchedulerSettings`), and bounded run history.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type SessionId, uuidv7 } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	assertCronSearchTime,
	cronHorizonError,
	isRepeatedWallMinute,
	prepareCronSchedule,
} from "../../shared/cron/cron.ts";
import {
	DEFAULT_SCHEDULER_SYSTEM_PROMPT,
	DEFAULT_SCRIPT_TIMEOUT_SEC,
	defaultSystemTimezone,
	type GuardedUpdateTaskInput,
	isValidIanaTimezone,
	type MakeScheduledTaskInput,
	parseClockHhMm,
	type QuietHours,
	type ScheduledTask,
	type ScheduledTaskRun,
	type ScheduleKind,
	type SchedulerConfigureInput,
	type SchedulerSettings,
	type TaskExecutionKind,
	type TaskRunStatus,
} from "./contract.ts";

const SCRIPT_LEASE_MARGIN_MS = 75_000;
const MAX_RUN_HISTORY = 200;
const DEFAULT_LEASE_MS = 60_000;
const REPAIR_BATCH_SIZE = 4;
const REPAIR_RETRY_MS = 5 * 60_000;
const SETTINGS_META_KEY = "settings_json";

interface TaskRow {
	id: string;
	name: string;
	session: string;
	conversation: string;
	kind: string;
	execution_kind: string | null;
	cron: string | null;
	run_at_ms: number | null;
	timezone: string;
	prompt: string;
	script_command: string | null;
	system_prompt_override: string | null;
	model_override_json: string | null;
	cwd: string | null;
	timeout_sec: number | null;
	quiet_start: string | null;
	quiet_end: string | null;
	enabled: number;
	muted: number;
	lease_token: string | null;
	lease_until_ms: number | null;
	next_run_ms: number | null;
	last_run_ms: number | null;
	last_status: string | null;
	created_at_ms: number;
	updated_at_ms: number;
}

interface RunRow {
	run_id: string;
	task_id: string;
	task_name: string;
	session: string;
	execution_kind: string | null;
	trigger_kind: string;
	status: string;
	started_at_ms: number;
	finished_at_ms: number;
	exit_code: number | null;
	output_summary: string | null;
	error: string | null;
	request_id: string;
}

export interface ClaimedDueTask {
	readonly task: ScheduledTask;
	readonly leaseToken: string;
	readonly leaseUntilMs: number;
	readonly runId: string;
	readonly requestId: string;
}

interface ScheduleIssue {
	readonly taskId: string;
	readonly error: unknown;
}

interface ScheduleMaintenance {
	readonly changed: boolean;
	readonly issues: readonly ScheduleIssue[];
}

interface DueClaim extends ScheduleMaintenance {
	readonly claimed: readonly ClaimedDueTask[];
}

function normalizeExecutionKind(value: unknown): TaskExecutionKind {
	return value === "script" ? "script" : "agent";
}

function defaultSettings(): SchedulerSettings {
	return {
		defaultExecutionKind: "agent",
		defaultModel: null,
		defaultSystemPrompt: DEFAULT_SCHEDULER_SYSTEM_PROMPT,
		defaultTimeoutSec: DEFAULT_SCRIPT_TIMEOUT_SEC,
		defaultTimezone: defaultSystemTimezone(),
	};
}

function rowToTask(row: TaskRow): ScheduledTask {
	let modelOverride: ModelChoice | null = null;
	if (row.model_override_json) {
		try {
			modelOverride = JSON.parse(row.model_override_json) as ModelChoice;
		} catch {
			modelOverride = null;
		}
	}
	const quietHours: QuietHours | null =
		row.quiet_start && row.quiet_end ? { start: row.quiet_start, end: row.quiet_end } : null;
	return {
		id: row.id,
		name: row.name,
		session: row.session as SessionId,
		conversation: row.conversation as ConversationKey,
		kind: row.kind as ScheduleKind,
		executionKind: normalizeExecutionKind(row.execution_kind),
		cron: row.cron,
		runAtMs: row.run_at_ms,
		timezone: row.timezone,
		prompt: row.prompt,
		...(row.execution_kind === "script" ? { command: row.script_command } : {}),
		systemPromptOverride: row.system_prompt_override ?? null,
		modelOverride,
		cwd: row.cwd ?? null,
		timeoutSec: row.timeout_sec ?? null,
		quietHours,
		enabled: row.enabled === 1,
		muted: row.muted === 1,
		nextRunMs: row.next_run_ms,
		lastRunMs: row.last_run_ms,
		lastStatus: (row.last_status as TaskRunStatus | null) ?? null,
		createdAtMs: row.created_at_ms,
		updatedAtMs: row.updated_at_ms,
	};
}

function rowToRun(row: RunRow): ScheduledTaskRun {
	return {
		runId: row.run_id,
		taskId: row.task_id,
		taskName: row.task_name,
		session: row.session as SessionId,
		...(row.execution_kind ? { executionKind: normalizeExecutionKind(row.execution_kind) } : {}),
		trigger: row.trigger_kind === "manual" ? "manual" : "schedule",
		status: row.status as TaskRunStatus,
		startedAtMs: row.started_at_ms,
		finishedAtMs: row.finished_at_ms,
		exitCode: row.exit_code ?? null,
		outputSummary: row.output_summary ?? null,
		error: row.error,
		requestId: row.request_id,
	};
}

function parseRunAtMs(runAt: string | undefined): number {
	if (!runAt) throw new Error("One-shot scheduled task requires an ISO timestamp (`runAt`).");
	const parsed = Date.parse(runAt);
	if (!Number.isFinite(parsed)) {
		throw new Error(`Invalid ISO timestamp for runAt: "${runAt}"`);
	}
	return Math.floor(parsed);
}

function validatedNextCronMs(
	cron: string | null,
	timezone: string,
	nowMs: number,
	quietHours: QuietHours | null,
): number {
	if (!cron) throw new Error("Cron task requires a `cron` expression.");
	assertCronSearchTime(nowMs);
	const schedule = prepareCronSchedule(cron, timezone, quietHours);
	if ("impossible" in schedule) throw schedule.impossible;
	const next = schedule.nextAfter(nowMs);
	if (next === null) throw cronHorizonError(cron);
	return next;
}

function quietWindow(start: string | null, end: string | null): QuietHours | null {
	// An incomplete saved window is invalid, not the same as no window.
	return start === null && end === null ? null : { start: start ?? "", end: end ?? "" };
}

function sameQuietEndpoint(next: string | null, previous: string | null): boolean {
	// Keep unchanged legacy text editable. For valid inputs compare the wall
	// minute, so trimming or padding a field does not reschedule a due task.
	if (next === previous) return true;
	if (next === null || previous === null) return false;
	try {
		return parseClockHhMm(next) === parseClockHhMm(previous);
	} catch {
		return false;
	}
}

function prepareSavedCron(row: TaskRow): ReturnType<typeof prepareCronSchedule> {
	if (!row.cron) throw new Error("Saved cron task is missing its expression.");
	return prepareCronSchedule(row.cron, row.timezone, quietWindow(row.quiet_start, row.quiet_end));
}

function bodyRequired(kind: TaskExecutionKind): Error {
	return new Error(
		kind === "script"
			? "Scheduled script task requires a non-empty shell `command`."
			: "Scheduled agent task requires a non-empty `prompt`.",
	);
}

function taskBody(kind: TaskExecutionKind, input: { prompt?: string; command?: string }): string | undefined {
	const body = kind === "script" ? input.command : input.prompt;
	const other = kind === "script" ? input.prompt : input.command;
	if (other !== undefined) {
		if (body === undefined) throw bodyRequired(kind);
		throw new Error(`Pass only ${kind === "script" ? "`command` for script tasks" : "`prompt` for agent tasks"}.`);
	}
	if (body === undefined) return undefined;
	if (!body.trim()) throw bodyRequired(kind);
	return body.trim();
}

export class SchedulerStore {
	readonly #db: DatabaseSync;
	#repairCursor = 0;
	#repairRetryAtMs = -Infinity;

	constructor(dbPath: string) {
		if (dbPath !== ":memory:") {
			mkdirSync(dirname(dbPath), { recursive: true });
		}
		this.#db = new DatabaseSync(dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL;");
		this.#db.exec("PRAGMA busy_timeout = 5000;");
		this.#migrate();
	}

	#hasColumn(table: string, column: string): boolean {
		const cols = this.#db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
		return cols.some((c) => c.name === column);
	}

	#migrate(): void {
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS scheduler_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			INSERT OR IGNORE INTO scheduler_meta (key, value) VALUES ('schema_version', '3');

			CREATE TABLE IF NOT EXISTS scheduled_tasks (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				session TEXT NOT NULL,
				conversation TEXT NOT NULL,
				kind TEXT NOT NULL,
				execution_kind TEXT NOT NULL DEFAULT 'agent',
				cron TEXT,
				run_at_ms INTEGER,
				timezone TEXT NOT NULL,
				prompt TEXT NOT NULL,
				script_command TEXT,
				system_prompt_override TEXT,
				model_override_json TEXT,
				cwd TEXT,
				timeout_sec INTEGER,
				quiet_start TEXT,
				quiet_end TEXT,
				enabled INTEGER NOT NULL DEFAULT 1,
				muted INTEGER NOT NULL DEFAULT 0,
				lease_token TEXT,
				lease_until_ms INTEGER,
				next_run_ms INTEGER,
				last_run_ms INTEGER,
				last_status TEXT,
				created_at_ms INTEGER NOT NULL,
				updated_at_ms INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks (enabled, next_run_ms);
			CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_session ON scheduled_tasks (session);

			CREATE TABLE IF NOT EXISTS task_runs (
				run_id TEXT PRIMARY KEY,
				task_id TEXT NOT NULL,
				task_name TEXT NOT NULL,
				session TEXT NOT NULL,
				execution_kind TEXT,
				trigger_kind TEXT NOT NULL,
				status TEXT NOT NULL,
				started_at_ms INTEGER NOT NULL,
				finished_at_ms INTEGER NOT NULL,
				exit_code INTEGER,
				output_summary TEXT,
				error TEXT,
				request_id TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_task_runs_started ON task_runs (started_at_ms DESC);
			CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs (task_id, started_at_ms DESC);
		`);

		// Upgrade v1 tables in place without data loss.
		if (!this.#hasColumn("scheduled_tasks", "execution_kind")) {
			this.#db.exec("ALTER TABLE scheduled_tasks ADD COLUMN execution_kind TEXT NOT NULL DEFAULT 'agent';");
		}
		if (!this.#hasColumn("scheduled_tasks", "system_prompt_override")) {
			this.#db.exec("ALTER TABLE scheduled_tasks ADD COLUMN system_prompt_override TEXT;");
		}
		if (!this.#hasColumn("scheduled_tasks", "cwd")) {
			this.#db.exec("ALTER TABLE scheduled_tasks ADD COLUMN cwd TEXT;");
		}
		if (!this.#hasColumn("scheduled_tasks", "timeout_sec")) {
			this.#db.exec("ALTER TABLE scheduled_tasks ADD COLUMN timeout_sec INTEGER;");
		}
		if (!this.#hasColumn("task_runs", "execution_kind")) {
			this.#db.exec("ALTER TABLE task_runs ADD COLUMN execution_kind TEXT;");
		}
		if (!this.#hasColumn("task_runs", "exit_code")) {
			this.#db.exec("ALTER TABLE task_runs ADD COLUMN exit_code INTEGER;");
		}
		if (!this.#hasColumn("task_runs", "output_summary")) {
			this.#db.exec("ALTER TABLE task_runs ADD COLUMN output_summary TEXT;");
		}
		if (!this.#hasColumn("scheduled_tasks", "script_command")) {
			this.#db.exec("ALTER TABLE scheduled_tasks ADD COLUMN script_command TEXT;");
		}
		// v2 reused the prompt column even when script mode was selected without an explicit command.
		// Keep the old text for review, but do not grant any old script permission to execute it.
		this.#db.exec(`
			UPDATE scheduled_tasks SET enabled = 0, next_run_ms = NULL
			WHERE execution_kind = 'script' AND script_command IS NULL AND (enabled = 1 OR next_run_ms IS NOT NULL);
			INSERT OR REPLACE INTO scheduler_meta (key, value) VALUES ('schema_version', '3');
		`);
	}

	close(): void {
		this.#db.close();
	}

	getSettings(): SchedulerSettings {
		const base = defaultSettings();
		const row = this.#db.prepare("SELECT value FROM scheduler_meta WHERE key = ?").get(SETTINGS_META_KEY) as
			| { value: string }
			| undefined;
		if (!row) return base;
		try {
			const parsed = JSON.parse(row.value) as Partial<SchedulerSettings>;
			const tz =
				typeof parsed.defaultTimezone === "string" && isValidIanaTimezone(parsed.defaultTimezone)
					? parsed.defaultTimezone
					: base.defaultTimezone;
			const timeoutSec =
				typeof parsed.defaultTimeoutSec === "number" && Number.isFinite(parsed.defaultTimeoutSec)
					? Math.max(1, Math.min(3_600, Math.round(parsed.defaultTimeoutSec)))
					: base.defaultTimeoutSec;
			return {
				defaultExecutionKind: normalizeExecutionKind(parsed.defaultExecutionKind),
				defaultModel: parsed.defaultModel ?? null,
				defaultSystemPrompt:
					typeof parsed.defaultSystemPrompt === "string" ? parsed.defaultSystemPrompt : base.defaultSystemPrompt,
				defaultTimeoutSec: timeoutSec,
				defaultTimezone: tz,
			};
		} catch {
			return base;
		}
	}

	updateSettings(patch: SchedulerConfigureInput): SchedulerSettings {
		const cur = this.getSettings();
		const nextTz = patch.defaultTimezone !== undefined ? patch.defaultTimezone.trim() : cur.defaultTimezone;
		if (!isValidIanaTimezone(nextTz)) {
			throw new Error(`Invalid IANA timezone: "${nextTz}"`);
		}
		const nextTimeout =
			patch.defaultTimeoutSec !== undefined
				? Math.max(1, Math.min(3_600, Math.round(patch.defaultTimeoutSec)))
				: cur.defaultTimeoutSec;
		const next: SchedulerSettings = {
			defaultExecutionKind: patch.defaultExecutionKind ?? cur.defaultExecutionKind,
			defaultModel: patch.defaultModel !== undefined ? patch.defaultModel : cur.defaultModel,
			defaultSystemPrompt:
				patch.defaultSystemPrompt !== undefined ? patch.defaultSystemPrompt : cur.defaultSystemPrompt,
			defaultTimeoutSec: nextTimeout,
			defaultTimezone: nextTz,
		};
		this.#db
			.prepare("INSERT OR REPLACE INTO scheduler_meta (key, value) VALUES (?, ?)")
			.run(SETTINGS_META_KEY, JSON.stringify(next));
		return next;
	}

	#taskRow(id: string): TaskRow | undefined {
		return this.#db.prepare("SELECT * FROM scheduled_tasks WHERE id = ?").get(id) as TaskRow | undefined;
	}

	getTask(id: string): ScheduledTask | null {
		const row = this.#taskRow(id);
		return row ? rowToTask(row) : null;
	}

	listTasks(session?: SessionId): ScheduledTask[] {
		const rows = (session
			? this.#db.prepare("SELECT * FROM scheduled_tasks WHERE session = ? ORDER BY created_at_ms DESC").all(session)
			: this.#db.prepare("SELECT * FROM scheduled_tasks ORDER BY created_at_ms DESC").all()) as unknown as TaskRow[];
		return rows.map(rowToTask);
	}

	listRuns(opts?: { taskId?: string; session?: SessionId; limit?: number }): ScheduledTaskRun[] {
		const limit = Math.max(1, Math.min(MAX_RUN_HISTORY, opts?.limit ?? 40));
		let rows: RunRow[];
		if (opts?.taskId !== undefined && opts.session !== undefined) {
			rows = this.#db
				.prepare("SELECT * FROM task_runs WHERE task_id = ? AND session = ? ORDER BY started_at_ms DESC LIMIT ?")
				.all(opts.taskId, opts.session, limit) as unknown as RunRow[];
		} else if (opts?.taskId !== undefined) {
			rows = this.#db
				.prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at_ms DESC LIMIT ?")
				.all(opts.taskId, limit) as unknown as RunRow[];
		} else if (opts?.session) {
			rows = this.#db
				.prepare("SELECT * FROM task_runs WHERE session = ? ORDER BY started_at_ms DESC LIMIT ?")
				.all(opts.session, limit) as unknown as RunRow[];
		} else {
			rows = this.#db
				.prepare("SELECT * FROM task_runs ORDER BY started_at_ms DESC LIMIT ?")
				.all(limit) as unknown as RunRow[];
		}
		return rows.map(rowToRun);
	}

	newTaskExecutionKind(input: MakeScheduledTaskInput): TaskExecutionKind {
		return (
			input.executionKind ??
			(input.command !== undefined && input.prompt === undefined
				? "script"
				: this.getSettings().defaultExecutionKind)
		);
	}

	createTask(
		input: MakeScheduledTaskInput & { readonly session: SessionId; readonly conversation: ConversationKey },
		nowMs = Date.now(),
	): ScheduledTask {
		const settings = this.getSettings();
		const executionKind = this.newTaskExecutionKind(input);
		const body = taskBody(executionKind, input);
		if (body === undefined) throw bodyRequired(executionKind);

		const timezone = input.timezone?.trim() || settings.defaultTimezone || defaultSystemTimezone();
		if (!isValidIanaTimezone(timezone)) {
			throw new Error(`Invalid IANA timezone: "${timezone}"`);
		}
		if (input.quietHours) {
			parseClockHhMm(input.quietHours.start);
			parseClockHhMm(input.quietHours.end);
		}

		let cron: string | null = null;
		let runAtMs: number | null = null;
		let nextRunMs: number | null = null;
		const enabled = input.enabled !== false;
		const muted = input.muted === true;

		if (input.kind === "cron") {
			if (!input.cron?.trim()) throw new Error("Cron task requires a `cron` expression.");
			cron = input.cron.trim();
			// Validate even when created disabled, so a never-firing schedule
			// is rejected up front rather than on a later enable.
			const next = validatedNextCronMs(cron, timezone, nowMs, input.quietHours ?? null);
			nextRunMs = enabled ? next : null;
		} else {
			runAtMs = parseRunAtMs(input.runAt);
			nextRunMs = enabled ? runAtMs : null;
		}

		const systemPromptOverride =
			input.systemPromptOverride !== undefined && input.systemPromptOverride !== null
				? input.systemPromptOverride.trim() || null
				: null;
		const cwd = input.cwd !== undefined && input.cwd !== null ? input.cwd.trim() || null : null;
		const timeoutSec =
			input.timeoutSec !== undefined && input.timeoutSec !== null
				? Math.max(1, Math.min(3_600, Math.round(input.timeoutSec)))
				: null;

		const id = uuidv7();
		this.#db
			.prepare(
				`INSERT INTO scheduled_tasks (
					id, name, session, conversation, kind, execution_kind, cron, run_at_ms, timezone, prompt, script_command,
					system_prompt_override, model_override_json, cwd, timeout_sec,
					quiet_start, quiet_end, enabled, muted,
					lease_token, lease_until_ms, next_run_ms, last_run_ms, last_status,
					created_at_ms, updated_at_ms
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?)`,
			)
			.run(
				id,
				input.name.trim(),
				input.session,
				input.conversation,
				input.kind,
				executionKind,
				cron,
				runAtMs,
				timezone,
				body,
				executionKind === "script" ? body : null,
				systemPromptOverride,
				input.modelOverride ? JSON.stringify(input.modelOverride) : null,
				cwd,
				timeoutSec,
				input.quietHours?.start ?? null,
				input.quietHours?.end ?? null,
				enabled ? 1 : 0,
				muted ? 1 : 0,
				nextRunMs,
				nowMs,
				nowMs,
			);
		return this.getTask(id)!;
	}

	updateTask(input: GuardedUpdateTaskInput, nowMs = Date.now()): ScheduledTask {
		const row = this.#taskRow(input.id);
		if (!row) throw new Error(`Scheduled task "${input.id}" not found.`);
		const existing = rowToTask(row);
		const changedMessage =
			"The task changed while you were editing. Copy your draft and reopen the editor to review the current task.";
		if (input.expectedUpdatedAtMs !== undefined && input.expectedUpdatedAtMs !== existing.updatedAtMs) {
			throw new Error(changedMessage);
		}

		const name = input.name !== undefined ? input.name.trim() : existing.name;
		const executionKind = input.executionKind !== undefined ? input.executionKind : existing.executionKind;
		const timezone = input.timezone !== undefined ? input.timezone.trim() : existing.timezone;
		const quietStart = input.quietHours === undefined ? row.quiet_start : (input.quietHours?.start ?? null);
		const quietEnd = input.quietHours === undefined ? row.quiet_end : (input.quietHours?.end ?? null);
		const quietHours = quietWindow(quietStart, quietEnd);

		const body = taskBody(executionKind, input);
		if (body === undefined && executionKind !== existing.executionKind) throw bodyRequired(executionKind);
		const prompt = body ?? existing.prompt;
		const command = executionKind === "script" ? (body ?? existing.command ?? null) : null;

		const systemPromptOverride =
			input.systemPromptOverride !== undefined
				? input.systemPromptOverride === null
					? null
					: input.systemPromptOverride.trim() || null
				: existing.systemPromptOverride;
		const modelOverride = input.modelOverride !== undefined ? input.modelOverride : existing.modelOverride;
		const cwd = input.cwd !== undefined ? (input.cwd === null ? null : input.cwd.trim() || null) : existing.cwd;
		const timeoutSec =
			input.timeoutSec !== undefined
				? input.timeoutSec === null
					? null
					: Math.max(1, Math.min(3_600, Math.round(input.timeoutSec)))
				: existing.timeoutSec;
		const enabled = input.enabled !== undefined ? input.enabled : existing.enabled;
		if (executionKind === "script" && enabled && command === null) throw bodyRequired(executionKind);
		const muted = input.muted !== undefined ? input.muted : existing.muted;

		let cron = existing.cron;
		let runAtMs = existing.runAtMs;
		let nextRunMs: number | null = null;

		if (existing.kind === "cron") {
			if (input.cron !== undefined) cron = input.cron.trim();
			const scheduleChanged =
				cron !== existing.cron ||
				timezone !== existing.timezone ||
				!sameQuietEndpoint(quietStart, row.quiet_start) ||
				!sameQuietEndpoint(quietEnd, row.quiet_end);
			if (scheduleChanged || (enabled && !existing.enabled)) {
				const next = validatedNextCronMs(cron, timezone, nowMs, quietHours);
				nextRunMs = enabled ? next : null;
			} else {
				// A metadata-only edit must not consume a due firing. Pausing an
				// unchanged legacy schedule must work even when its data is invalid.
				nextRunMs = enabled ? existing.nextRunMs : null;
			}
		} else {
			if (!isValidIanaTimezone(timezone)) throw new Error(`Invalid IANA timezone: "${timezone}"`);
			if (quietHours) {
				parseClockHhMm(quietHours.start);
				parseClockHhMm(quietHours.end);
			}
			if (input.runAt !== undefined) runAtMs = parseRunAtMs(input.runAt);
			nextRunMs = enabled && runAtMs !== null ? runAtMs : null;
		}

		const result = this.#db
			.prepare(
				`UPDATE scheduled_tasks SET
					name = ?, execution_kind = ?, cron = ?, run_at_ms = ?, timezone = ?, prompt = ?, script_command = ?,
					system_prompt_override = ?, model_override_json = ?, cwd = ?, timeout_sec = ?,
					quiet_start = ?, quiet_end = ?,
					enabled = ?, muted = ?, next_run_ms = ?, updated_at_ms = MAX(updated_at_ms + 1, ?)
				WHERE id = ? AND (? IS NULL OR updated_at_ms = ?)`,
			)
			.run(
				name,
				executionKind,
				cron,
				runAtMs,
				timezone,
				prompt,
				command,
				systemPromptOverride,
				modelOverride ? JSON.stringify(modelOverride) : null,
				cwd,
				timeoutSec,
				quietStart,
				quietEnd,
				enabled ? 1 : 0,
				muted ? 1 : 0,
				nextRunMs,
				nowMs,
				input.id,
				input.expectedUpdatedAtMs ?? null,
				input.expectedUpdatedAtMs ?? null,
			);
		if (Number(result.changes) === 0) throw new Error(changedMessage);

		return this.getTask(input.id)!;
	}

	setEnabled(id: string, enabled: boolean, nowMs = Date.now()): ScheduledTask {
		return this.updateTask({ id, enabled }, nowMs);
	}

	removeTask(id: string): boolean {
		const res = this.#db.prepare("DELETE FROM scheduled_tasks WHERE id = ?").run(id);
		return Number(res.changes) > 0;
	}

	repairCronSchedules(nowMs = Date.now()): ScheduleMaintenance {
		assertCronSearchTime(nowMs);
		if (this.#repairCursor === 0 && nowMs < this.#repairRetryAtMs) return { changed: false, issues: [] };
		const rows = this.#db
			.prepare(
				`SELECT rowid AS repair_rowid, * FROM scheduled_tasks
				 WHERE enabled = 1 AND kind = 'cron' AND next_run_ms IS NULL
				   AND (execution_kind <> 'script' OR script_command IS NOT NULL)
				   AND (lease_until_ms IS NULL OR lease_until_ms <= ?) AND rowid > ?
				 ORDER BY rowid ASC LIMIT ?`,
			)
			.all(nowMs, this.#repairCursor, REPAIR_BATCH_SIZE) as unknown as (TaskRow & { repair_rowid: number })[];

		// Search outside the due-claim path and without a SQLite write lock.
		// An unresolved row cannot starve the rest of the batch or sweep.
		const issues: ScheduleIssue[] = [];
		const repairs: { row: TaskRow; next: number | null; impossible?: Error }[] = [];
		for (const row of rows) {
			try {
				const schedule = prepareSavedCron(row);
				if ("impossible" in schedule) repairs.push({ row, next: null, impossible: schedule.impossible });
				else {
					const next = schedule.nextAfter(nowMs);
					if (next === null) throw cronHorizonError(row.cron!);
					repairs.push({ row, next });
				}
			} catch (error) {
				issues.push({ taskId: row.id, error });
			}
		}

		let changed = false;
		const retry = issues.length > 0;
		if (repairs.length > 0) {
			this.#db.exec("BEGIN IMMEDIATE;");
			try {
				const update = this.#db.prepare(
					`UPDATE scheduled_tasks SET enabled = ?, next_run_ms = ?,
					 updated_at_ms = MAX(updated_at_ms + 1, ?)
					 WHERE id = ? AND updated_at_ms = ? AND enabled = 1 AND next_run_ms IS NULL
					   AND lease_token IS ? AND lease_until_ms IS ?`,
				);
				for (const { row, next, impossible } of repairs) {
					const result = update.run(
						next === null ? 0 : 1,
						next,
						nowMs,
						row.id,
						row.updated_at_ms,
						row.lease_token,
						row.lease_until_ms,
					);
					if (result.changes === 0) continue;
					changed = true;
					if (impossible) issues.push({ taskId: row.id, error: impossible });
				}
				this.#db.exec("COMMIT;");
			} catch (error) {
				this.#db.exec("ROLLBACK;");
				throw error;
			}
		}
		if (retry) this.#repairRetryAtMs = nowMs + REPAIR_RETRY_MS;
		this.#repairCursor = rows.length === REPAIR_BATCH_SIZE ? rows.at(-1)!.repair_rowid : 0;
		return { changed, issues };
	}

	claimDueTasks(
		nowMs = Date.now(),
		leaseMs = DEFAULT_LEASE_MS,
		limit = 16,
		running: readonly string[] = [],
	): DueClaim {
		assertCronSearchTime(nowMs);
		if (!Number.isSafeInteger(limit) || limit < 0 || limit > 16)
			throw new RangeError("Expected a claim limit from 0 to 16.");
		if (!limit) return { claimed: [], changed: false, issues: [] };
		const blocked = running.length ? `AND id NOT IN (${running.map(() => "?").join(", ")})` : "";
		this.#db.exec("BEGIN IMMEDIATE;");
		try {
			const dueRows = this.#db
				.prepare(
					`SELECT * FROM scheduled_tasks
					 WHERE enabled = 1
					   AND (execution_kind <> 'script' OR script_command IS NOT NULL)
					   AND next_run_ms IS NOT NULL
					   AND next_run_ms <= ?
					   AND (lease_until_ms IS NULL OR lease_until_ms <= ?)
					 ${blocked}
					 ORDER BY next_run_ms ASC, id ASC
					 LIMIT ?`,
				)
				.all(nowMs, nowMs, ...running, limit) as unknown as TaskRow[];

			const settings = this.getSettings();
			const claimed: ClaimedDueTask[] = [];
			const issues: ScheduleIssue[] = [];
			let changed = false;
			for (const row of dueRows) {
				const task = rowToTask(row);
				let nextRunMs: number | null = null;
				if (task.kind === "cron") {
					let schedule: ReturnType<typeof prepareSavedCron> | undefined;
					let issue: unknown;
					try {
						schedule = prepareSavedCron(row);
					} catch (error) {
						issue = error;
					}
					if (!schedule || "impossible" in schedule) {
						// Do not dispatch a known invalid schedule. Only a proof of
						// impossibility disables it; other failures enter bounded repair.
						this.#db
							.prepare(
								`UPDATE scheduled_tasks SET enabled = ?, next_run_ms = NULL,
							 updated_at_ms = MAX(updated_at_ms + 1, ?) WHERE id = ?`,
							)
							.run(schedule ? 0 : 1, nowMs, row.id);
						issues.push({ taskId: row.id, error: schedule?.impossible ?? issue });
						changed = true;
						continue;
					}
					try {
						nextRunMs = schedule.nextAfter(nowMs);
						if (nextRunMs === null) throw cronHorizonError(row.cron!);
					} catch (error) {
						// The already-due firing still goes out; repair retries its
						// future projection instead of disabling the task.
						issues.push({ taskId: row.id, error });
					}
					if (row.next_run_ms !== null && isRepeatedWallMinute(row.next_run_ms, task.timezone)) {
						// A schedule saved before the once-per-wall-minute policy may have the second
						// copy in SQLite. Project its next firing without claiming the duplicate.
						this.#db
							.prepare(`UPDATE scheduled_tasks SET next_run_ms = ?,
       updated_at_ms = MAX(updated_at_ms + 1, ?) WHERE id = ?`)
							.run(nextRunMs, nowMs, row.id);
						changed = true;
						continue;
					}
				}
				const leaseToken = uuidv7();
				const runId = uuidv7();
				const requestId = `rcarmo.scheduler:${runId}`;
				const nextEnabled = task.kind === "cron" ? 1 : 0;
				const leaseUntilMs =
					nowMs +
					(task.executionKind === "script"
						? Math.max(leaseMs, (task.timeoutSec ?? settings.defaultTimeoutSec) * 1000 + SCRIPT_LEASE_MARGIN_MS)
						: leaseMs);

				this.#db
					.prepare(
						`UPDATE scheduled_tasks SET
							lease_token = ?,
							lease_until_ms = ?,
							enabled = ?,
							next_run_ms = ?,
							updated_at_ms = MAX(updated_at_ms + 1, ?)
						WHERE id = ?`,
					)
					.run(leaseToken, leaseUntilMs, nextEnabled, nextRunMs, nowMs, task.id);

				claimed.push({
					task: this.getTask(task.id)!,
					leaseToken,
					leaseUntilMs,
					runId,
					requestId,
				});
			}
			this.#db.exec("COMMIT;");
			return { claimed, changed, issues };
		} catch (err) {
			try {
				this.#db.exec("ROLLBACK;");
			} catch {
				// Ignore rollback error.
			}
			throw err;
		}
	}

	/** Heartbeat: extend a live claim's lease. Never shortens it; a stale token renews nothing. */
	renewLease(taskId: string, leaseToken: string, leaseUntilMs: number): boolean {
		const res = this.#db
			.prepare(
				`UPDATE scheduled_tasks
				 SET lease_until_ms = MAX(COALESCE(lease_until_ms, 0), ?)
				 WHERE id = ? AND lease_token = ?`,
			)
			.run(leaseUntilMs, taskId, leaseToken);
		return Number(res.changes) > 0;
	}

	completeRun(entry: {
		readonly runId: string;
		readonly taskId: string;
		readonly taskName: string;
		readonly session: SessionId;
		readonly executionKind?: TaskExecutionKind;
		readonly trigger: "schedule" | "manual";
		readonly status: TaskRunStatus;
		readonly startedAtMs: number;
		readonly finishedAtMs: number;
		readonly exitCode?: number | null;
		readonly outputSummary?: string | null;
		readonly error: string | null;
		readonly requestId: string;
		readonly leaseToken?: string | undefined;
	}): ScheduledTaskRun {
		this.#db.exec("BEGIN IMMEDIATE;");
		try {
			this.#db
				.prepare(
					`INSERT INTO task_runs (
						run_id, task_id, task_name, session, execution_kind, trigger_kind, status,
						started_at_ms, finished_at_ms, exit_code, output_summary, error, request_id
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					entry.runId,
					entry.taskId,
					entry.taskName,
					entry.session,
					entry.executionKind ?? null,
					entry.trigger,
					entry.status,
					entry.startedAtMs,
					entry.finishedAtMs,
					entry.exitCode ?? null,
					entry.outputSummary ?? null,
					entry.error,
					entry.requestId,
				);

			this.#db
				.prepare(
					`UPDATE scheduled_tasks SET
						last_run_ms = ?,
						last_status = ?,
						lease_token = CASE WHEN lease_token = ? THEN NULL ELSE lease_token END,
						lease_until_ms = CASE WHEN lease_token = ? THEN NULL ELSE lease_until_ms END,
						updated_at_ms = MAX(updated_at_ms + 1, ?)
					WHERE id = ?`,
				)
				.run(
					entry.finishedAtMs,
					entry.status,
					entry.leaseToken ?? "",
					entry.leaseToken ?? "",
					entry.finishedAtMs,
					entry.taskId,
				);

			this.#db
				.prepare(
					`DELETE FROM task_runs WHERE run_id NOT IN (
						SELECT run_id FROM task_runs ORDER BY started_at_ms DESC LIMIT ?
					)`,
				)
				.run(MAX_RUN_HISTORY);

			this.#db.exec("COMMIT;");
		} catch (err) {
			try {
				this.#db.exec("ROLLBACK;");
			} catch {
				// Ignore rollback error.
			}
			throw err;
		}

		return {
			runId: entry.runId,
			taskId: entry.taskId,
			taskName: entry.taskName,
			session: entry.session,
			...(entry.executionKind ? { executionKind: entry.executionKind } : {}),
			trigger: entry.trigger,
			status: entry.status,
			startedAtMs: entry.startedAtMs,
			finishedAtMs: entry.finishedAtMs,
			exitCode: entry.exitCode ?? null,
			outputSummary: entry.outputSummary ?? null,
			error: entry.error,
			requestId: entry.requestId,
		};
	}
}
