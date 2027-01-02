// The native-only board store: config roundtrip, minted task ids, the task -> origin session map (insert / native
// view / record result / reopen / counts), the single-use nonce, the durable-document id, and the channel read the
// pane maps with `toProjectRow`.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it } from "node:test";
import { DEFAULT_BOARD_CONFIG } from "../contract.ts";
import { toProjectRow } from "../src/view.ts";
import { BoardStore } from "../store.ts";

let dir: string;
let store: BoardStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "board-store-"));
	store = new BoardStore(join(dir, "nested", "board.sqlite"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const insert = (over: Partial<Parameters<BoardStore["insertTask"]>[0]> = {}) =>
	store.insertTask({
		taskId: "1",
		session: "sess-A",
		bot: "grok",
		text: "do it",
		channel: "work/p",
		nonce: "n1",
		nowMs: 1,
		...over,
	});

it("returns the off-by-default config until one is stored, then roundtrips it", () => {
	assert.deepEqual(store.config(), DEFAULT_BOARD_CONFIG);
	assert.equal(store.config().enabled, false);
	const next = { ...DEFAULT_BOARD_CONFIG, enabled: true, fallbackChannel: "ops" };
	store.setConfig(next);
	assert.deepEqual(store.config(), next);
});

it("mints monotonic, unique task ids persisted across store instances", () => {
	assert.equal(store.nextTaskId(), "1");
	assert.equal(store.nextTaskId(), "2");
	assert.equal(store.nextTaskId(), "3");
	// The counter is persisted: a fresh store on the same file continues, never reusing an id.
	const path = join(dir, "nested", "board.sqlite");
	store.close();
	store = new BoardStore(path);
	assert.equal(store.nextTaskId(), "4");
});

it("inserts a delegated task, exposes its native view, and counts it as pending", () => {
	insert({ taskId: "42", channel: "work/p", nonce: "nonce-xyz" });
	const native = store.nativeTaskById("42");
	assert.equal(native?.session, "sess-A");
	assert.equal(native?.bot, "grok");
	assert.equal(native?.channel, "work/p");
	assert.equal(native?.nonce, "nonce-xyz");
	assert.equal(native?.used, false);
	assert.equal(native?.delivered, false);
	assert.equal(store.trackedCount(), 1);
	assert.equal(store.deliveredCount(), 0);
	// The slim view reads pending with no result.
	const slim = store.taskById("42");
	assert.equal(slim?.state, "pending");
	assert.equal(slim?.result, null);
	assert.equal(slim?.createdAt, new Date(1).toISOString());
});

it("records a result (completed/failed), which marks it delivered and shows in the slim view", () => {
	insert({ taskId: "42" });
	store.recordResult("42", "completed", "the findings", 10);
	assert.equal(store.trackedCount(), 0);
	assert.equal(store.deliveredCount(), 1);
	assert.equal(store.nativeTaskById("42")?.delivered, true);
	const slim = store.taskById("42");
	assert.equal(slim?.state, "completed");
	assert.equal(slim?.result, "the findings");

	insert({ taskId: "43", nonce: "n43" });
	store.recordResult("43", "failed", "could not reach source", 11);
	assert.equal(store.taskById("43")?.state, "failed");
	assert.equal(store.taskById("43")?.result, "could not reach source");
});

it("reopenTask clears the outcome for a follow-up round (pending again), matching only a known task", () => {
	insert({ taskId: "42" });
	store.recordResult("42", "completed", "v1", 10);
	assert.equal(store.taskById("42")?.state, "completed");
	assert.equal(store.reopenTask("42"), true);
	assert.equal(store.taskById("42")?.state, "pending");
	assert.equal(store.taskById("42")?.result, null);
	assert.equal(store.nativeTaskById("42")?.delivered, false);
	assert.equal(store.trackedCount(), 1);
	// An unknown task reports no match.
	assert.equal(store.reopenTask("nope"), false);
});

it("issues, reads and single-use-consumes the native callback nonce; a fresh nonce resets used", () => {
	insert({ taskId: "42", nonce: "first" });
	assert.equal(store.nativeTaskById("42")?.used, false);
	assert.equal(store.consumeNativeNonce("42"), true);
	assert.equal(store.nativeTaskById("42")?.used, true);
	assert.equal(store.consumeNativeNonce("42"), false);
	// A follow-up re-wake issues a fresh nonce, clearing used.
	store.setNativeNonce("42", "second");
	assert.equal(store.nativeTaskById("42")?.nonce, "second");
	assert.equal(store.nativeTaskById("42")?.used, false);
	assert.equal(store.consumeNativeNonce("42"), true);
});

it("nativeTaskById / taskById return undefined for an unknown task; consuming its nonce is a no-op", () => {
	assert.equal(store.nativeTaskById("nope"), undefined);
	assert.equal(store.taskById("nope"), undefined);
	assert.equal(store.consumeNativeNonce("nope"), false);
});

it("trackedTaskById returns the core mapping for the reply ownership guard", () => {
	assert.equal(store.trackedTaskById("42"), undefined);
	insert({ taskId: "42", session: "sess-A", bot: "grok", text: "do it" });
	const t = store.trackedTaskById("42");
	assert.equal(t?.session, "sess-A");
	assert.equal(t?.bot, "grok");
	assert.equal(t?.text, "do it");
});

it("tasksInChannel lists a channel's tasks oldest-first and maps to pane rows", () => {
	insert({ taskId: "1", session: "sess-A", channel: "work/p", nonce: "a", nowMs: 1 });
	insert({ taskId: "2", session: "sess-B", channel: "work/p", nonce: "b", nowMs: 2, bot: null });
	insert({ taskId: "3", session: "sess-A", channel: "work/other", nonce: "c", nowMs: 3 });
	store.recordResult("1", "completed", "done", 5);

	const rows = store.tasksInChannel("work/p");
	assert.deepEqual(
		rows.map((r) => r.id),
		["1", "2"],
	);
	// Store-backed listProjectTasks composition: map to the pane row with per-session isMine.
	const mapped = rows.map((r) => toProjectRow(r, "sess-A"));
	assert.equal(mapped[0].state, "completed");
	assert.equal(mapped[0].resultSnippet, "done");
	assert.equal(mapped[0].isMine, true);
	assert.equal(mapped[1].isMine, false);
	assert.equal(mapped[1].bot, null);
});

it("tracks a result document per task: idempotent record and counts", () => {
	insert({ taskId: "42", nonce: "a" });
	insert({ taskId: "43", nonce: "b" });
	assert.equal(store.docIdFor("42"), null);
	assert.equal(store.docCount(), 0);
	store.recordDoc("42", "doc-42", "ws-42");
	assert.equal(store.docIdFor("42"), "doc-42");
	assert.equal(store.docCount(), 1);
	// The doc id and its workspace surface on the mapped pane row, so the pane can link to the artifact.
	const mapped = store.tasksInChannel("work/p").find((r) => r.id === "42");
	assert.equal(mapped?.docId, "doc-42");
	assert.equal(mapped?.docWorkspace, "ws-42");
	store.recordDoc("42", "doc-42b");
	assert.equal(store.docIdFor("42"), "doc-42b");
	assert.equal(store.docCount(), 1);
});

it("dismiss archives a task: it leaves the board but stays in history, and is idempotent", () => {
	insert({ taskId: "1", channel: "work/p", nonce: "a", nowMs: 1 });
	insert({ taskId: "2", channel: "work/p", nonce: "b", nowMs: 2 });
	assert.equal(store.channelOf("1"), "work/p");
	assert.equal(store.channelOf("nope"), null);
	assert.equal(store.dismiss("1"), true);
	// Gone from the board listing, but the row (and its id) still exists.
	assert.deepEqual(
		store.tasksInChannel("work/p").map((r) => r.id),
		["2"],
	);
	assert.ok(store.taskById("1"));
	// Idempotent: a second dismiss of the same task changes nothing.
	assert.equal(store.dismiss("1"), false);
	assert.equal(store.dismiss("unknown"), false);
});

it("migrates a store created before the native-only columns existed", () => {
	const mdir = mkdtempSync(join(tmpdir(), "board-migrate-"));
	const dbPath = join(mdir, "board.sqlite");
	// Simulate an older store: board_tasks WITHOUT native_nonce / native_nonce_used / result_state / result_text / doc_id.
	const old = new DatabaseSync(dbPath);
	old.exec(
		"CREATE TABLE board_tasks (task_id TEXT PRIMARY KEY, session TEXT NOT NULL, bot TEXT, text TEXT NOT NULL, " +
			"channel TEXT NOT NULL, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER)",
	);
	old.prepare(
		"INSERT INTO board_tasks (task_id, session, bot, text, channel, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
	).run("7", "sess-old", "grok", "legacy", "work", 1);
	old.close();
	// Opening with the current BoardStore adds the missing columns; the native view and a fresh result work on the legacy row.
	const migrated = new BoardStore(dbPath);
	try {
		const row = migrated.nativeTaskById("7");
		assert.equal(row?.session, "sess-old");
		assert.equal(row?.nonce, null);
		assert.equal(row?.used, false);
		migrated.setNativeNonce("7", "fresh");
		assert.equal(migrated.nativeTaskById("7")?.nonce, "fresh");
		assert.equal(migrated.consumeNativeNonce("7"), true);
		migrated.recordResult("7", "completed", "ok", 9);
		assert.equal(migrated.taskById("7")?.state, "completed");
	} finally {
		migrated.close();
		rmSync(mdir, { recursive: true, force: true });
	}
});

it("timeoutCandidates lists only pending, non-delivered, non-dismissed tasks with their waked time", () => {
	insert({ taskId: "1", nowMs: 1_000 });
	insert({ taskId: "2", nowMs: 2_000 });
	insert({ taskId: "3", nowMs: 3_000 });
	insert({ taskId: "4", nowMs: 4_000 });
	store.recordResult("2", "completed", "done", 5_000); // delivered -> excluded
	store.dismiss("3"); // dismissed -> excluded
	const cands = store.timeoutCandidates();
	assert.deepEqual(
		cands.map((c) => c.taskId),
		["1", "4"],
	);
	const first = cands.find((c) => c.taskId === "1");
	assert.equal(first?.wakedAtMs, 1_000);
	assert.equal(first?.session, "sess-A");
	assert.equal(first?.nonce, "n1");
});

it("recordTimeout claims a pending task once (idempotent) and surfaces it as a failed outcome", () => {
	insert({ taskId: "1", nowMs: 1_000 });
	assert.equal(store.recordTimeout("1", "No response within 30 minutes.", 9_000), true);
	const t = store.taskById("1");
	assert.equal(t?.state, "failed");
	assert.equal(t?.result, "No response within 30 minutes.");
	// A second timeout is a no-op (already closed).
	assert.equal(store.recordTimeout("1", "again", 10_000), false);
	// It no longer counts as pending, and drops out of the candidate list.
	assert.equal(store.trackedCount(), 0);
	assert.equal(store.timeoutCandidates().length, 0);
});

it("recordTimeout does not touch a task that already completed or was dismissed", () => {
	insert({ taskId: "1", nowMs: 1_000 });
	insert({ taskId: "2", nowMs: 1_000 });
	store.recordResult("1", "completed", "ok", 2_000);
	store.dismiss("2");
	assert.equal(store.recordTimeout("1", "late", 9_000), false);
	assert.equal(store.recordTimeout("2", "late", 9_000), false);
	assert.equal(store.taskById("1")?.state, "completed");
});

it("a late result is still accepted after a timeout (the nonce was never consumed)", () => {
	insert({ taskId: "1", nonce: "n1", nowMs: 1_000 });
	store.recordTimeout("1", "No response within 30 minutes.", 9_000);
	// The nonce is untouched, so the result route can still consume it and record the real outcome.
	assert.equal(store.nativeTaskById("1")?.used, false);
	assert.equal(store.consumeNativeNonce("1"), true);
	store.recordResult("1", "completed", "the real brief", 12_000);
	assert.equal(store.taskById("1")?.state, "completed");
	assert.equal(store.taskById("1")?.result, "the real brief");
});

it("reopenTask restarts the watchdog clock (waked_at) so a follow-up gets the full timeout", () => {
	insert({ taskId: "1", nowMs: 1_000 });
	store.recordResult("1", "failed", "nope", 2_000);
	store.reopenTask("1", 50_000);
	const cand = store.timeoutCandidates().find((c) => c.taskId === "1");
	assert.equal(cand?.wakedAtMs, 50_000);
});

it("backfills waked_at_ms from created_at_ms when migrating an older store", () => {
	const mdir = mkdtempSync(join(tmpdir(), "board-waked-"));
	const dbPath = join(mdir, "board.sqlite");
	const old = new DatabaseSync(dbPath);
	old.exec(
		"CREATE TABLE board_tasks (task_id TEXT PRIMARY KEY, session TEXT NOT NULL, bot TEXT, text TEXT NOT NULL, " +
			"channel TEXT NOT NULL, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER)",
	);
	old.prepare(
		"INSERT INTO board_tasks (task_id, session, bot, text, channel, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
	).run("7", "sess-old", "grok", "legacy", "work", 4_242);
	old.close();
	const migrated = new BoardStore(dbPath);
	try {
		assert.equal(migrated.timeoutCandidates().find((c) => c.taskId === "7")?.wakedAtMs, 4_242);
	} finally {
		migrated.close();
		rmSync(mdir, { recursive: true, force: true });
	}
});

it("terminalOutcome is null while pending, and reads completed/failed/timeout distinctly", () => {
	insert({ taskId: "9", nonce: "n9" });
	assert.equal(store.terminalOutcome("9"), null);
	store.recordResult("9", "completed", "done well", 10);
	assert.deepEqual(store.terminalOutcome("9"), { state: "completed", text: "done well" });

	insert({ taskId: "10", nonce: "n10" });
	store.recordResult("10", "failed", "it broke", 10);
	assert.deepEqual(store.terminalOutcome("10"), { state: "failed", text: "it broke" });

	insert({ taskId: "11", nonce: "n11" });
	store.recordTimeout("11", "no reply in 5 minutes", 10);
	// A watchdog timeout is kept distinct from a bot-reported failure.
	assert.deepEqual(store.terminalOutcome("11"), { state: "timeout", text: "no reply in 5 minutes" });
	assert.equal(store.terminalOutcome("missing"), null);
});

it("marks and reads the inline-wait flag, and a reply (reopen) clears it", () => {
	insert({ taskId: "12", nonce: "n12" });
	assert.equal(store.isInlineWait("12"), false);
	store.markInlineWait("12");
	assert.equal(store.isInlineWait("12"), true);
	// markInlineWait is idempotent and a no-op for an unknown task.
	store.markInlineWait("12");
	assert.equal(store.isInlineWait("12"), true);
	assert.doesNotThrow(() => store.markInlineWait("missing"));
	// A follow-up round is async again: reopen clears the inline-wait flag.
	store.reopenTask("12", 20);
	assert.equal(store.isInlineWait("12"), false);
});

it("migrates an older store without inline_wait, defaulting it to 0", () => {
	const mdir = mkdtempSync(join(tmpdir(), "board-inline-"));
	const dbPath = join(mdir, "board.sqlite");
	const old = new DatabaseSync(dbPath);
	old.exec(
		"CREATE TABLE board_tasks (task_id TEXT PRIMARY KEY, session TEXT NOT NULL, bot TEXT, text TEXT NOT NULL, " +
			"channel TEXT NOT NULL, created_at_ms INTEGER NOT NULL)",
	);
	old.prepare(
		"INSERT INTO board_tasks (task_id, session, bot, text, channel, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
	).run("7", "sess-old", "grok", "legacy", "work", 4_242);
	old.close();
	const migrated = new BoardStore(dbPath);
	try {
		assert.equal(migrated.isInlineWait("7"), false);
		migrated.markInlineWait("7");
		assert.equal(migrated.isInlineWait("7"), true);
	} finally {
		migrated.close();
		rmSync(mdir, { recursive: true, force: true });
	}
});
