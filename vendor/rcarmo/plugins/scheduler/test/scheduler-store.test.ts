import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	ThingsList,
	until,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	builtInPlugin,
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { nextCronFireMs, parseCronExpression } from "../../../shared/cron/cron.ts";
import { SchedulerService } from "../contract.ts";
import { SessionSchedulerBridge } from "../own.ts";
import { SchedulerStore } from "../store.ts";

const testSession = ids.session("sched-1");
const mainConv = "1" as ConversationKey;

it("accepts leap schedules, rejects proven impossibilities and repairs a legacy leap task", async () => {
	const dir = await mkdtemp(join(tmpdir(), "sched-leap-"));
	try {
		const dbFile = join(dir, "scheduler.sqlite");
		const store = new SchedulerStore(dbFile);
		try {
			const base = {
				name: "Leap",
				session: testSession,
				conversation: mainConv,
				kind: "cron" as const,
				timezone: "UTC",
				prompt: "Check.",
			};
			const nowMs = Date.parse("2027-03-01T00:00:00Z");
			const leap = store.createTask({ ...base, cron: "0 0 29 2 *" }, nowMs);
			assert.equal(leap.enabled, true);
			assert.equal(leap.nextRunMs, Date.parse("2028-02-29T00:00:00Z"));
			// Impossible dates are rejected even when created disabled, as are
			// schedules whose quiet hours cover every firing.
			assert.throws(() => store.createTask({ ...base, cron: "0 0 31 4 *" }, nowMs), /can never fire/);
			assert.throws(
				() => store.createTask({ ...base, cron: "0 0 31 4 *", enabled: false }, nowMs),
				/can never fire/,
			);
			assert.throws(
				() => store.createTask({ ...base, cron: "0 0 * * *", quietHours: { start: "23:00", end: "07:00" } }, nowMs),
				/can never fire/,
			);
			assert.throws(() => store.updateTask({ id: leap.id, cron: "0 0 30 2 *" }, nowMs), /can never fire/);
			assert.equal(store.getTask(leap.id)?.cron, "0 0 29 2 *");

			// Legacy rows stored enabled with a null next run: Feb 29 lies
			// beyond the old 366-day horizon, and April 31 can never fire.
			const raw = new DatabaseSync(dbFile);
			raw.exec(`UPDATE scheduled_tasks SET next_run_ms = NULL WHERE id = '${leap.id}';`);
			raw.close();
			assert.deepEqual(store.claimDueTasks(nowMs).claimed, []);
			assert.equal(store.getTask(leap.id)?.nextRunMs, null);
			assert.deepEqual(store.repairCronSchedules(nowMs), { changed: true, issues: [] });
			assert.equal(store.getTask(leap.id)?.nextRunMs, Date.parse("2028-02-29T00:00:00Z"));
			const rawAgain = new DatabaseSync(dbFile);
			rawAgain.exec(`UPDATE scheduled_tasks SET cron = '0 0 31 4 *', next_run_ms = NULL WHERE id = '${leap.id}';`);
			rawAgain.close();
			assert.deepEqual(store.claimDueTasks(nowMs).claimed, []);
			assert.equal(store.updateTask({ id: leap.id, name: "Renamed while enabled" }, nowMs).nextRunMs, null);
			const repair = store.repairCronSchedules(nowMs);
			assert.equal(repair.changed, true);
			assert.match(String(repair.issues[0]?.error), /day of month does not exist/);
			const stuck = store.getTask(leap.id);
			assert.equal(stuck?.enabled, false);
			assert.equal(stuck?.nextRunMs, null);
			// Renaming or disabling the legacy task stays possible; enabling
			// it again is rejected.
			assert.equal(store.updateTask({ id: leap.id, name: "Renamed" }, nowMs).name, "Renamed");
			assert.throws(() => store.setEnabled(leap.id, true, nowMs), /can never fire/);
		} finally {
			store.close();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("fires a fall-back wall-clock time once, supports month/weekday names, and rejects malformed fields", () => {
	// America/New_York falls back 2026-11-01: 01:30 occurs at 05:30Z (EDT) and 06:30Z (EST).
	assert.equal(
		nextCronFireMs("30 1 * * *", "America/New_York", Date.parse("2026-11-01T04:00:00Z")),
		Date.parse("2026-11-01T05:30:00Z"),
	);
	assert.equal(
		nextCronFireMs("30 1 * * *", "America/New_York", Date.parse("2026-11-01T05:30:00Z")),
		Date.parse("2026-11-02T06:30:00Z"),
	);
	// Europe/Lisbon falls back 2026-10-25: 01:30 occurs at 00:30Z (WEST) and 01:30Z (WET).
	assert.equal(
		nextCronFireMs("30 1 * * *", "Europe/Lisbon", Date.parse("2026-10-25T00:30:00Z")),
		Date.parse("2026-10-26T01:30:00Z"),
	);
	// A sub-hourly schedule also skips the repeated hour instead of double-firing each minute.
	assert.equal(
		nextCronFireMs("*/30 * * * *", "America/New_York", Date.parse("2026-11-01T05:30:00Z")),
		Date.parse("2026-11-01T07:00:00Z"),
	);

	const named = parseCronExpression("0 9 * JAN MON");
	assert.deepEqual([...named.months], [1]);
	assert.deepEqual([...named.daysOfWeek], [1]);
	const ranges = parseCronExpression("0 9 * jan-mar mon-fri");
	assert.deepEqual([...ranges.months], [1, 2, 3]);
	assert.deepEqual([...ranges.daysOfWeek], [1, 2, 3, 4, 5]);
	assert.equal(
		nextCronFireMs("0 9 * JAN MON", "UTC", Date.parse("2026-12-24T00:00:00Z")),
		Date.parse("2027-01-04T09:00:00Z"),
	);

	for (const bad of [
		"1-2-3 * * * *",
		"1/2/3 * * * *",
		"0 9 * FOO *",
		"0 9 * * FUNDAY",
		"0 9 5- * *",
		"*/0 * * * *",
		"1e1 * * * *",
	]) {
		assert.throws(() => parseCronExpression(bad), Error, bad);
	}
});

it("reprojects a persisted second DST copy instead of dispatching it", async (test) => {
	const dir = await mkdtemp(join(tmpdir(), "sched-dst-migration-"));
	const filename = join(dir, "scheduler.sqlite");
	const store = new SchedulerStore(filename);
	const raw = new DatabaseSync(filename);
	test.after(async () => {
		raw.close();
		store.close();
		await rm(dir, { recursive: true, force: true });
	});
	const task = store.createTask(
		{
			...cronTask,
			session: testSession,
			conversation: mainConv,
			prompt: "Check",
			enabled: true,
			cron: "30 1 * * *",
			timezone: "America/New_York",
		},
		Date.parse("2026-11-01T04:00:00Z"),
	);
	const repeated = Date.parse("2026-11-01T06:30:00Z");
	raw.prepare("UPDATE scheduled_tasks SET next_run_ms = ? WHERE id = ?").run(repeated, task.id);
	assert.deepEqual(store.claimDueTasks(repeated), { claimed: [], changed: true, issues: [] });
	assert.equal(store.getTask(task.id)?.nextRunMs, Date.parse("2026-11-02T06:30:00Z"));
});

it("leases a script claim for at least its timeout and renews only for the lease holder", () => {
	const store = new SchedulerStore(":memory:");
	try {
		const baseMs = Date.parse("2026-12-24T08:00:00Z");
		const task = store.createTask(
			{
				name: "Long script",
				session: testSession,
				conversation: mainConv,
				kind: "cron",
				cron: "* * * * *",
				timezone: "UTC",
				executionKind: "script",
				command: "sleep 3600",
				timeoutSec: 3_600,
			},
			baseMs,
		);
		const claimMs = Date.parse("2026-12-24T08:01:00Z");
		const [claimed] = store.claimDueTasks(claimMs).claimed;
		assert.ok(claimed);
		assert.equal(claimed.task.id, task.id);
		assert.ok(claimed.leaseUntilMs >= claimMs + 3_600_000, "lease must cover the script timeout");
		// The next minute's occurrence is due but must not be claimed while this run may still execute.
		assert.deepEqual(store.claimDueTasks(claimMs + 61_000).claimed, []);
		// Heartbeat renewal is fenced by the lease token and never shortens the lease.
		assert.equal(store.renewLease(task.id, "not-the-holder", claimMs + 7_200_000), false);
		assert.equal(store.renewLease(task.id, claimed.leaseToken, claimMs + 1_000), true);
		assert.deepEqual(store.claimDueTasks(claimMs + 61_000).claimed, []);
		assert.equal(store.renewLease(task.id, claimed.leaseToken, claimMs + 7_200_000), true);
		assert.deepEqual(store.claimDueTasks(claimMs + 3_700_000).claimed, []);
		// The claim limit bounds how many due tasks one tick can take.
		assert.deepEqual(store.claimDueTasks(claimMs + 7_300_000, undefined, 0).claimed, []);
		assert.equal(store.claimDueTasks(claimMs + 7_300_000, undefined, 1).claimed.length, 1);
	} finally {
		store.close();
	}
});

it("does not claim a locally active task after its persisted lease expires", () => {
	const store = new SchedulerStore(":memory:");
	try {
		const start = Date.parse("2026-12-26T00:00:00Z");
		const make = (name: string) =>
			store.createTask(
				{
					...cronTask,
					name,
					session: testSession,
					conversation: mainConv,
					prompt: "Check",
					enabled: true,
					cron: "* * * * *",
					timezone: "UTC",
				},
				start,
			);
		const active = make("Active");
		const claim = store.claimDueTasks(start + 60_000, 1);
		assert.equal(claim.claimed[0]?.task.id, active.id);
		const other = make("Other");
		const next = store.claimDueTasks(start + 120_000, undefined, 2, [active.id]);
		assert.deepEqual(
			next.claimed.map((row) => row.task.id),
			[other.id],
		);
	} finally {
		store.close();
	}
});

it("migrates v1 SQLite schemas in-place, persists global defaults, and enforces atomic lease claims", async () => {
	const dir = await mkdtemp(join(tmpdir(), "sched-v1-"));
	const dbFile = join(dir, "scheduler.sqlite");
	try {
		// Seed a v1 schema database without v2 columns.
		const legacyDb = new DatabaseSync(dbFile);
		legacyDb.exec(`
			CREATE TABLE scheduler_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO scheduler_meta (key, value) VALUES ('schema_version', '1');
			CREATE TABLE scheduled_tasks (
				id TEXT PRIMARY KEY, name TEXT NOT NULL, session TEXT NOT NULL, conversation TEXT NOT NULL,
				kind TEXT NOT NULL, cron TEXT, run_at_ms INTEGER, timezone TEXT NOT NULL, prompt TEXT NOT NULL,
				model_override_json TEXT, quiet_start TEXT, quiet_end TEXT, enabled INTEGER NOT NULL DEFAULT 1,
				muted INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until_ms INTEGER, next_run_ms INTEGER,
				last_run_ms INTEGER, last_status TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
			);
			INSERT INTO scheduled_tasks VALUES (
				'legacy-1', 'Legacy task', '${testSession}', '1', 'cron', '0 9 * * *', NULL, 'UTC', 'Check logs.',
				NULL, NULL, NULL, 1, 0, NULL, NULL, 1798102800000, NULL, NULL, 1798090000000, 1798090000000
			);
			CREATE TABLE task_runs (
				run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, task_name TEXT NOT NULL, session TEXT NOT NULL,
				trigger_kind TEXT NOT NULL, status TEXT NOT NULL, started_at_ms INTEGER NOT NULL,
				finished_at_ms INTEGER NOT NULL, error TEXT, request_id TEXT NOT NULL
			);
		`);
		legacyDb.close();

		const store = new SchedulerStore(dbFile);
		try {
			const migrated = store.getTask("legacy-1");
			assert.ok(migrated !== null);
			assert.equal(migrated.executionKind, "agent");
			assert.equal(migrated.cwd, null);
			assert.equal(migrated.timeoutSec, null);

			// Update defaults to script mode + custom timeout and verify new tasks inherit them.
			const updatedSettings = store.updateSettings({
				defaultExecutionKind: "script",
				defaultTimeoutSec: 45,
				defaultTimezone: "Europe/Lisbon",
				defaultSystemPrompt: "Be brief.",
			});
			assert.equal(updatedSettings.defaultExecutionKind, "script");
			assert.equal(updatedSettings.defaultTimeoutSec, 45);
			assert.equal(updatedSettings.defaultTimezone, "Europe/Lisbon");

			const baseMs = Date.parse("2026-12-24T08:00:00Z");
			const scriptTask = store.createTask(
				{
					name: "Disk check",
					session: testSession,
					conversation: mainConv,
					kind: "once",
					runAt: "2026-12-24T08:30:00Z",
					command: "df -h",
					cwd: "/tmp",
				},
				baseMs,
			);
			assert.equal(scriptTask.executionKind, "script");
			assert.equal(scriptTask.timezone, "Europe/Lisbon");
			assert.equal(scriptTask.prompt, "df -h");
			assert.equal(scriptTask.cwd, "/tmp");

			const due1 = store.claimDueTasks(Date.parse("2026-12-24T08:31:00Z")).claimed;
			assert.equal(due1.length, 1);
			assert.equal(due1[0]!.task.id, scriptTask.id);
			assert.equal(due1[0]!.task.enabled, false);

			assert.deepEqual(store.claimDueTasks(Date.parse("2026-12-24T08:31:05Z")).claimed, []);

			const completed = store.completeRun({
				runId: due1[0]!.runId,
				taskId: scriptTask.id,
				taskName: scriptTask.name,
				session: testSession,
				executionKind: "script",
				trigger: "schedule",
				status: "succeeded",
				startedAtMs: Date.parse("2026-12-24T08:31:00Z"),
				finishedAtMs: Date.parse("2026-12-24T08:31:01Z"),
				exitCode: 0,
				outputSummary: "Filesystem Size Used Avail",
				error: null,
				requestId: due1[0]!.requestId,
				leaseToken: due1[0]!.leaseToken,
			});
			assert.equal(completed.status, "succeeded");
			assert.equal(completed.exitCode, 0);
			assert.equal(completed.outputSummary, "Filesystem Size Used Avail");
		} finally {
			store.close();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

const cronTask = {
	name: "Boundary test",
	kind: "cron",
	cron: "0 * * * *",
	timezone: "UTC",
	enabled: false,
} as const;

it("keeps an enabled task's due timestamp on schedule-neutral edits, including normalized quiet times", () => {
	const store = new SchedulerStore(":memory:");
	const minute = Date.parse("2026-12-24T09:00:00Z");
	try {
		const task = store.createTask(
			{
				...cronTask,
				session: testSession,
				conversation: mainConv,
				prompt: "Check",
				enabled: true,
				quietHours: { start: " 23:00 ", end: "7:00" },
			},
			minute - 1,
		);
		assert.equal(task.nextRunMs, minute);
		assert.deepEqual(store.claimDueTasks(minute - 1).claimed, []);
		const renamed = store.updateTask(
			{
				id: task.id,
				expectedUpdatedAtMs: task.updatedAtMs,
				name: "Renamed",
				quietHours: { end: "07:00", start: "23:00" },
			},
			minute,
		);
		assert.equal(renamed.nextRunMs, minute);
		const [due] = store.claimDueTasks(minute).claimed;
		assert.equal(due?.task.id, task.id);
		assert.equal(due.task.nextRunMs, minute + 3_600_000);
		assert.equal(
			store.updateTask({ id: task.id, quietHours: { start: "23:00", end: "10:15" } }, minute).nextRunMs,
			minute + 7_200_000,
		);
		assert.equal(
			store.updateTask({ id: task.id, cron: "30 * * * *", quietHours: null }, minute).nextRunMs,
			minute + 1_800_000,
		);
		assert.equal(store.setEnabled(task.id, false, minute).nextRunMs, null);
		assert.equal(store.setEnabled(task.id, true, minute + 1_800_000).nextRunMs, minute + 5_400_000);
	} finally {
		store.close();
	}
});

it("does not disable a valid due firing when its future search ends at the horizon", () => {
	const store = new SchedulerStore(":memory:");
	const dueAtMs = 8.64e15;
	try {
		const task = store.createTask(
			{
				...cronTask,
				session: testSession,
				conversation: mainConv,
				prompt: "Check",
				enabled: true,
			},
			dueAtMs - 1,
		);
		assert.equal(task.nextRunMs, dueAtMs);
		const due = store.claimDueTasks(dueAtMs);
		assert.equal(due.claimed.length, 1);
		assert.equal(due.claimed[0]?.task.enabled, true);
		assert.equal(due.claimed[0]?.task.nextRunMs, null);
		assert.match(String(due.issues[0]?.error), /eight-year search window/);
		assert.throws(
			() =>
				store.createTask(
					{
						...cronTask,
						session: testSession,
						conversation: mainConv,
						prompt: "Check",
						enabled: true,
					},
					dueAtMs,
				),
			/eight-year search window/,
		);
	} finally {
		store.close();
	}
});

it("isolates malformed due schedules and retries uncertain legacy rows in bounded, rotating batches", async (test) => {
	const dir = await mkdtemp(join(tmpdir(), "sched-bad-cron-"));
	const dbPath = join(dir, "scheduler.sqlite");
	const store = new SchedulerStore(dbPath);
	const raw = new DatabaseSync(dbPath);
	test.after(async () => {
		raw.close();
		store.close();
		await rm(dir, { recursive: true, force: true });
	});
	const dueAtMs = Date.parse("2028-02-29T00:00:00Z");
	const make = () =>
		store.createTask(
			{
				...cronTask,
				session: testSession,
				conversation: mainConv,
				prompt: "Check",
				enabled: true,
			},
			dueAtMs - 1,
		);
	const bad = Array.from({ length: 4 }, make);
	const good = make();
	const stuck = make();
	raw.prepare("UPDATE scheduled_tasks SET cron = NULL WHERE id = ?").run(bad[0]!.id);
	raw.prepare("UPDATE scheduled_tasks SET timezone = 'Invalid/Zone' WHERE id = ?").run(bad[1]!.id);
	raw.prepare("UPDATE scheduled_tasks SET quiet_start = '23:00' WHERE id = ?").run(bad[2]!.id);
	raw.prepare("UPDATE scheduled_tasks SET cron = 'invalid' WHERE id = ?").run(bad[3]!.id);
	raw.prepare("UPDATE scheduled_tasks SET next_run_ms = NULL WHERE id = ?").run(stuck.id);

	const due = store.claimDueTasks(dueAtMs);
	assert.deepEqual(
		due.claimed.map(({ task }) => task.id),
		[good.id],
	);
	assert.equal(due.issues.length, 4);
	assert.equal(due.changed, true);
	assert.equal(store.getTask(stuck.id)?.nextRunMs, null);
	const first = store.repairCronSchedules(dueAtMs);
	assert.equal(first.changed, false);
	assert.equal(first.issues.length, 4);
	for (const item of bad) assert.equal(store.getTask(item.id)?.enabled, true);
	const second = store.repairCronSchedules(dueAtMs + 15_000);
	assert.deepEqual(second, { changed: true, issues: [] });
	assert.equal(store.getTask(stuck.id)?.nextRunMs, dueAtMs + 3_600_000);
	assert.deepEqual(store.repairCronSchedules(dueAtMs + 30_000), { changed: false, issues: [] });
	assert.equal(store.repairCronSchedules(dueAtMs + 300_000).issues.length, 4);

	const partialWindow = bad[2]!;
	assert.equal(store.updateTask({ id: partialWindow.id, name: "Still half a window" }, dueAtMs).enabled, true);
	assert.equal(store.setEnabled(partialWindow.id, false, dueAtMs).enabled, false);
	assert.throws(() => store.setEnabled(partialWindow.id, true, dueAtMs), /Expected HH:MM/);
	assert.equal(store.updateTask({ id: partialWindow.id, quietHours: null, enabled: true }, dueAtMs).enabled, true);

	const legacy = bad[3]!;
	assert.equal(store.updateTask({ id: legacy.id, name: "New name" }, dueAtMs).enabled, true);
	assert.equal(store.setEnabled(legacy.id, false, dueAtMs).enabled, false);
	assert.throws(() => store.setEnabled(legacy.id, true, dueAtMs), /5-field cron/);
});

it("projects repair candidates without a write lock, then fences the saved revision and lease", async (test) => {
	const dir = await mkdtemp(join(tmpdir(), "sched-repair-fence-"));
	const dbPath = join(dir, "scheduler.sqlite");
	const store = new SchedulerStore(dbPath);
	const raw = new DatabaseSync(dbPath);
	test.after(async () => {
		raw.close();
		store.close();
		await rm(dir, { recursive: true, force: true });
	});
	const now = Date.parse("2027-03-01T00:00:00Z");
	const make = () =>
		store.createTask(
			{
				...cronTask,
				session: testSession,
				conversation: mainConv,
				prompt: "Check",
				enabled: true,
				cron: "0 0 29 2 *",
			},
			now,
		);
	const staleRevision = make();
	const staleLease = make();
	const activeLease = make();
	raw.exec("PRAGMA busy_timeout = 0; UPDATE scheduled_tasks SET next_run_ms = NULL;");
	raw.prepare("UPDATE scheduled_tasks SET lease_token = 'active', lease_until_ms = ? WHERE id = ?").run(
		now + 60_000,
		activeLease.id,
	);

	const original = Intl.DateTimeFormat.prototype.formatToParts;
	const parts = test.mock.method(
		Intl.DateTimeFormat.prototype,
		"formatToParts",
		function (this: Intl.DateTimeFormat, date?: number | Date) {
			// Write from a second connection after selection and before the repair CAS.
			// This would fail immediately under a write transaction on the first connection.
			raw.prepare("UPDATE scheduled_tasks SET updated_at_ms = updated_at_ms + 1 WHERE id = ?").run(staleRevision.id);
			raw.prepare("UPDATE scheduled_tasks SET lease_token = 'new', lease_until_ms = ? WHERE id = ?").run(
				now + 60_000,
				staleLease.id,
			);
			return original.call(this, date);
		},
		{ times: 1 },
	);
	try {
		const repair = store.repairCronSchedules(now);
		assert.deepEqual(repair, { changed: false, issues: [] });
		for (const task of [staleRevision, staleLease, activeLease])
			assert.equal(store.getTask(task.id)?.nextRunMs, null);
	} finally {
		parts.mock.restore();
	}
	assert.equal(store.repairCronSchedules(now + 1).changed, true);
	assert.equal(store.getTask(staleRevision.id)?.nextRunMs, Date.parse("2028-02-29T00:00:00Z"));
	assert.equal(store.getTask(staleLease.id)?.nextRunMs, null);
	assert.equal(store.getTask(activeLease.id)?.nextRunMs, null);
	assert.equal(store.repairCronSchedules(now + 60_000).changed, true);
	assert.equal(store.getTask(staleLease.id)?.nextRunMs, Date.parse("2028-02-29T00:00:00Z"));
	assert.equal(store.getTask(activeLease.id)?.nextRunMs, Date.parse("2028-02-29T00:00:00Z"));
});

it("publishes one revision from a repair-only tick, with no scheduled attempts", { timeout: 35_000 }, async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "sched-repair-tick-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	await stagePlugin(isolated, "scheduler");
	const server = await testServer({ plugins: [isolated] }, context);
	try {
		const dbPath = join(server.dataDir, "scheduler", "scheduler.sqlite");
		const fixture = new SchedulerStore(dbPath);
		const taskIds: string[] = [];
		try {
			for (const name of ["First legacy task", "Second legacy task"]) {
				const task = fixture.createTask(
					{
						...cronTask,
						name,
						session: testSession,
						conversation: mainConv,
						prompt: "Check",
						enabled: true,
					},
					Date.parse("2096-03-01T00:00:00Z"),
				);
				taskIds.push(task.id);
			}
		} finally {
			fixture.close();
		}
		const admin = await server.client(await owner(server, context), context);
		await admin.root(async (call) => {
			const svc = await call.get(SchedulerService, {});
			const initial = await until(svc.revision, () => true, within("initial scheduler revision", call));
			const raw = new DatabaseSync(dbPath);
			try {
				raw.exec("UPDATE scheduled_tasks SET next_run_ms = NULL;");
			} finally {
				raw.close();
			}
			const revised = await until(
				svc.revision,
				(revision) => revision > initial,
				within("repair-only revision", call),
			);
			assert.equal(revised, initial + 1);
			const { tasks, runs } = await svc.list({}, call);
			assert.deepEqual(runs, []);
			assert.equal(tasks.filter((task) => taskIds.includes(task.id) && task.nextRunMs !== null).length, 2);
			assert.equal(await until(svc.revision, () => true, call), initial + 1);
		}, context);
	} finally {
		await server.close(context);
	}
});

it("requires a fresh body in the destination mode and rejects mismatched body fields", () => {
	const store = new SchedulerStore(":memory:");
	try {
		const base = { ...cronTask, session: testSession, conversation: mainConv };
		store.updateSettings({ defaultExecutionKind: "script" });
		assert.throws(() => store.createTask({ ...base, prompt: "agent text" }), /requires.*command/);
		assert.throws(() => store.createTask({ ...base, command: "  " }), /requires.*command/);
		assert.throws(
			() => store.createTask({ ...base, executionKind: "agent", command: "shell text" }),
			/requires.*prompt/,
		);
		const agent = store.createTask({ ...base, executionKind: "agent", prompt: "agent text" });
		assert.throws(() => store.updateTask({ id: agent.id, executionKind: "script" }), /requires.*command/);
		assert.throws(
			() => store.updateTask({ id: agent.id, executionKind: "script", prompt: "agent text" }),
			/requires.*command/,
		);
		assert.equal(store.getTask(agent.id)?.executionKind, "agent");
		const script = store.updateTask({ id: agent.id, executionKind: "script", command: "printf ok" });
		assert.equal(script.command, "printf ok");
		assert.equal(store.updateTask({ id: script.id, name: "renamed" }).command, script.command);
		assert.throws(() => store.updateTask({ id: script.id, prompt: "agent text" }), /requires.*command/);
		assert.throws(() => store.updateTask({ id: script.id, executionKind: "agent" }), /requires.*prompt/);
		assert.equal(
			store.updateTask({ id: script.id, executionKind: "agent", prompt: "agent text" }).command,
			undefined,
		);
	} finally {
		store.close();
	}
});

it("refuses a stale schedule edit even when another caller changed it in the same millisecond", () => {
	const store = new SchedulerStore(":memory:");
	try {
		const t = Date.now();
		const original = store.createTask(
			{ ...cronTask, session: testSession, conversation: mainConv, prompt: "Check" },
			t,
		);
		const revised = store.updateTask(
			{ id: original.id, name: "Changed", expectedUpdatedAtMs: original.updatedAtMs },
			t,
		);
		assert.ok(revised.updatedAtMs > original.updatedAtMs);
		assert.throws(
			() => store.updateTask({ id: original.id, name: "Stale edit", expectedUpdatedAtMs: original.updatedAtMs }, t),
			/changed while you were editing/,
		);
		assert.deepEqual(store.getTask(original.id), revised);
	} finally {
		store.close();
	}
});

it("disables v2 script tasks until an owner explicitly saves a command", async () => {
	const dir = await mkdtemp(join(tmpdir(), "sched-v2-"));
	try {
		const path = join(dir, "scheduler.sqlite");
		const before = new SchedulerStore(path);
		const task = before.createTask({
			...cronTask,
			session: testSession,
			conversation: mainConv,
			enabled: true,
			command: "printf old",
		});
		before.close();
		const db = new DatabaseSync(path);
		db.exec(`ALTER TABLE scheduled_tasks DROP COLUMN script_command;
			UPDATE scheduler_meta SET value = '2' WHERE key = 'schema_version';`);
		db.close();
		const after = new SchedulerStore(path);
		try {
			const old = after.getTask(task.id);
			assert.equal(old?.enabled, false);
			assert.equal(old?.nextRunMs, null);
			assert.equal(old?.command, null);
			assert.equal(old?.prompt, "printf old");
			assert.throws(() => after.setEnabled(task.id, true), /requires.*command/);
			assert.deepEqual(after.claimDueTasks(task.nextRunMs!).claimed, []);
			const approved = after.updateTask({ id: task.id, command: "printf reviewed", enabled: true });
			assert.equal(approved.command, "printf reviewed");
			assert.equal(approved.enabled, true);
		} finally {
			after.close();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("enforces script and bridge permissions, executes only in the target environment, and persists the agent model choice", async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "sched-isolated-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	const pluginDir = await stagePlugin(isolated, "scheduler");
	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	test.after(() => server.close(context));
	const admin = await server.client(await owner(server, context), context);
	const machine = await admin.root(async (call) => {
		const ref = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
		const list = await ref.list.watch(call);
		try {
			const machine = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
			assert.ok(machine);
			return machine;
		} finally {
			await list.stop();
		}
	}, context);
	const folder = join(server.home, "scheduler-test");
	await mkdir(folder);
	const harness = await testHarness(
		server,
		{
			plugins: [pluginDir, TEST_PLACES, builtInPlugin("environments")],
			settings: "agent thing",
			location: { machine, folder: folder as FolderPath },
		},
		context,
	);
	try {
		const noLocation = await testHarness(server, { plugins: [pluginDir] }, context);
		try {
			// By default the real session has a scratch folder even if the test worker's fixture has no location.
			await noLocation.host.root(async (call) => {
				const open = await noLocation.harness(call);
				await open.ready(call);
				assert.ok(open.objects?.agent.moveLocation);
				await open.objects.agent.moveLocation({ location: null }, call);
			}, context);
			const ownerTasks = await admin.root(async (call) => {
				const svc = await call.get(SchedulerService, {});
				const base = { ...cronTask, session: harness.session };
				await svc.configure({ defaultExecutionKind: "script", defaultTimeoutSec: 30 }, call);
				const { task: script } = await svc.make({ ...base, command: "printf x >> runs.txt; pwd" }, call);
				const { task: agent } = await svc.make(
					{ ...base, executionKind: "agent", prompt: "Check the schedule." },
					call,
				);
				const { task: nowhere } = await svc.make(
					{ ...base, session: noLocation.session, command: "printf unexpected > runs.txt", cwd: folder },
					call,
				);
				const { task: badConversation } = await svc.make(
					{
						...base,
						conversation: "999" as ConversationKey,
						command: "printf unexpected > runs.txt",
						cwd: folder,
					},
					call,
				);
				return { script, agent, nowhere, badConversation };
			}, context);

			const nonowner = await server.client(
				await person(server, { name: "Non-owner", in: [harness.session] }, context),
				context,
			);
			await assert.rejects(
				nonowner.root((call) => call.get(SchedulerService, {}), context),
				/owner/i,
			);
			await assert.rejects(
				admin.root((call) => call.get(SessionSchedulerBridge, { session: harness.session }), context),
				/server dispatch only/,
			);
			await assert.rejects(
				harness.host.root((call) => call.get(SessionSchedulerBridge, { session: harness.session }), context, {
					principal: undefined,
				}),
				/server dispatch only|anonymous caller/,
			);

			await harness.host.root(async (call) => {
				const svc = await call.get(SchedulerService, {});
				const { script, agent, nowhere } = ownerTasks;
				await assert.rejects(
					svc.make({ ...cronTask, executionKind: "script", command: "printf nope" }, call),
					/machine owner/,
				);
				await assert.rejects(svc.make({ ...cronTask, command: "printf nope" }, call), /machine owner/);
				await assert.rejects(
					svc.update({ id: agent.id, executionKind: "script", command: "printf nope" }, call),
					/machine owner/,
				);
				await assert.rejects(svc.update({ id: script.id, cwd: "/tmp" }, call), /machine owner/);
				await assert.rejects(
					svc.update({ id: script.id, executionKind: "agent", prompt: "nope" }, call),
					/machine owner/,
				);
				await assert.rejects(svc.resume({ id: script.id }, call), /machine owner/);
				await assert.rejects(svc.runNow({ id: script.id, force: true }, call), /machine owner/);
				await assert.rejects(svc.configure({ defaultTimeoutSec: 3_600 }, call), /machine owner/);
				await assert.rejects(svc.runNow({ id: nowhere.id }, call), /own session/);
				await assert.rejects(
					svc.make({ ...cronTask, session: nowhere.session, executionKind: "agent", prompt: "nope" }, call),
					/own session/,
				);
				await assert.rejects(
					call.get(SessionSchedulerBridge, { session: harness.session }),
					/server dispatch only/,
				);
				assert.ok((await svc.list({}, call)).tasks.every((task) => task.session === harness.session));
			}, context);

			await admin.root(async (call) => {
				const svc = await call.get(SchedulerService, {});
				const { run } = await svc.runNow({ id: ownerTasks.script.id, force: true }, call);
				assert.equal(run.status, "succeeded", String(run.error));
				assert.equal(run.exitCode, 0);
				assert.equal(run.outputSummary, folder);
				// The time limit is in seconds all the way to the environment.
				const { task: slow } = await svc.make(
					{ ...cronTask, session: harness.session, command: "sleep 20", timeoutSec: 1 },
					call,
				);
				const startedMs = Date.now();
				const late = await svc.runNow({ id: slow.id, force: true }, call);
				assert.equal(late.run.status, "failed");
				assert.match(late.run.error ?? "", /timeout/);
				assert.ok(Date.now() - startedMs < 15_000, "the script was stopped at its limit");
				const missingEnv = await svc.runNow({ id: ownerTasks.nowhere.id, force: true }, call);
				assert.equal(missingEnv.run.status, "failed");
				assert.match(missingEnv.run.error ?? "", /no working location/);
				const missingConv = await svc.runNow({ id: ownerTasks.badConversation.id, force: true }, call);
				assert.equal(missingConv.run.status, "failed");
				assert.match(missingConv.run.error ?? "", /Conversation.*not found/);
			}, context);
			assert.equal(
				await readFile(join(folder, "runs.txt"), "utf8"),
				"x",
				"only the authorised execution wrote to the target",
			);

			let capturedToolResult = "";
			let provider: ModelChoice["provider"] | undefined;
			harness.respond([
				(_req, _options, _state, model) => {
					provider = model.provider as ModelChoice["provider"];
					return fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `
								const task = await tools.rcarmo__scheduler__task__make({ kind: "cron", cron: "0 * * * *", name: "Recurring", prompt: "Check status" });
								const paused = await tools.rcarmo__scheduler__task__pause({ id: task.task.id });
								const resumed = await tools.rcarmo__scheduler__task__resume({ id: task.task.id });
								let badModelRejected = false;
								try {
									await tools.rcarmo__scheduler__task__update({ id: task.task.id, modelOverride: { provider: "nonexistent-provider", model: "ghost-1", thinking: "off" } });
								} catch { badModelRejected = true; }
								await tools.rcarmo__scheduler__pane__open({});
								const close = await tools.rcarmo__scheduler__pane__close({});
								return { paused: !paused.task.enabled, resumed: resumed.task.enabled, badModelRejected, closed: close.closed };
							`,
						}),
						{ stopReason: "toolUse" },
					);
				},
				(req) => {
					capturedToolResult = JSON.stringify(req.messages.at(-1));
					return fauxAssistantMessage("Scheduler tool checks done.");
				},
			]);
			assert.equal((await harness.ask("Run scheduler tool checks", context)).status, "done");
			for (const field of ["badModelRejected", "paused", "resumed", "closed"]) {
				assert.ok(capturedToolResult.includes(`\\"${field}\\":true`), capturedToolResult);
			}
			assert.ok(provider);
			const override = { provider, model: "faux-thinking", thinking: "low" } as ModelChoice;
			const models: string[] = [];
			let scheduledInput = "";
			harness.respond([
				(req, _options, _state, model) => {
					scheduledInput = JSON.stringify(req.messages.at(-1));
					models.push(model.id);
					return fauxAssistantMessage("Scheduled turn.");
				},
				(_req, _options, _state, model) => {
					models.push(model.id);
					return fauxAssistantMessage("Ordinary turn.");
				},
			]);
			// Exercise the bridge in the scripted harness. The real server routes to a separate production worker.
			await harness.host.root(
				async (call) => {
					const bridge = await call.get(SessionSchedulerBridge, { session: harness.session });
					const result = await bridge.dispatchPrompt(
						{
							conversation: ownerTasks.agent.conversation,
							taskName: ownerTasks.agent.name,
							prompt: ownerTasks.agent.prompt,
							requestId: "scheduler-model-test",
							modelOverride: override,
						},
						call,
					);
					assert.equal(result.dispatched, true, String(result.error));
				},
				context,
				{ principal: { kind: "server" } },
			);
			assert.equal((await harness.ask("Ordinary turn after scheduler dispatch", context)).status, "done");
			assert.match(scheduledInput, /Scheduled task: Boundary test/);
			assert.deepEqual(models, ["faux-thinking", "faux-thinking"]);
		} finally {
			await noLocation.close(context);
		}
	} finally {
		await harness.close(context);
	}
});

it("records a bridge failure without running the script on the server", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "sched-server-only-"));
	try {
		const pluginDir = await stagePlugin(isolated, "scheduler");
		// Run the real Scheduler server with no Scheduler bridge on the session worker.
		await rm(join(pluginDir, "worker.ts"));
		const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER] }, context);
		try {
			const harness = await testHarness(server, { plugins: [] }, context);
			try {
				await server.host.root(async (call) => {
					const svc = await call.get(SchedulerService, {});
					const { task } = await svc.make(
						{
							...cronTask,
							session: harness.session,
							command: "printf unexpected > wrong-host.txt",
							cwd: isolated,
						},
						call,
					);
					const { run } = await svc.runNow({ id: task.id }, call);
					assert.equal(run.status, "failed");
					assert.ok(run.error);
				}, context);
				await assert.rejects(readFile(join(isolated, "wrong-host.txt")), { code: "ENOENT" });
			} finally {
				await harness.close(context);
			}
		} finally {
			await server.close(context);
		}
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
});
