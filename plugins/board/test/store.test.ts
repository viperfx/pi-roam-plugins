// The board store: config roundtrip, the task -> origin session map (track / undelivered / markDelivered / counts),
// held claims, the doorbell cursor, and the last-error marker.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { DEFAULT_BOARD_CONFIG } from "../contract.ts";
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

it("returns the off-by-default config until one is stored, then roundtrips it", () => {
	assert.deepEqual(store.config(), DEFAULT_BOARD_CONFIG);
	assert.equal(store.config().enabled, false);
	const next = { ...DEFAULT_BOARD_CONFIG, enabled: true, channel: "ops" };
	store.setConfig(next);
	assert.deepEqual(store.config(), next);
});

it("tracks a delegated task, lists it as undelivered, then marks it delivered", () => {
	store.trackTask({ taskId: "42", session: "sess-A", bot: "grok", text: "do it", channel: "work", nowMs: 1 });
	store.trackTask({ taskId: "43", session: "sess-B", bot: null, text: "other", channel: "work", nowMs: 2 });
	const pending = store.undeliveredTasks();
	assert.equal(pending.length, 2);
	assert.equal(pending[0]?.taskId, "42");
	assert.equal(pending[0]?.session, "sess-A");
	assert.equal(pending[0]?.bot, "grok");
	assert.equal(store.trackedCount(), 2);
	assert.equal(store.deliveredCount(), 0);

	store.markDelivered("42", 10);
	assert.deepEqual(
		store.undeliveredTasks().map((t) => t.taskId),
		["43"],
	);
	assert.equal(store.trackedCount(), 1);
	assert.equal(store.deliveredCount(), 1);
	// Marking again is a no-op (idempotent).
	store.markDelivered("42", 20);
	assert.equal(store.deliveredCount(), 1);
});

it("reopenTask re-tracks a delivered task for follow-up without re-delivering or touching the dedup set", () => {
	store.trackTask({ taskId: "42", session: "sess-A", bot: "grok", text: "do it", channel: "work", nowMs: 1 });
	store.markReplyForwarded("42", "10", 2); // a reply handled at completion
	store.markDelivered("42", 3);
	// Delivered: no longer tracked as undelivered.
	assert.deepEqual(
		store.undeliveredTasks().map((t) => t.taskId),
		[],
	);
	assert.equal(store.deliveredCount(), 1);

	// Re-open for a follow-up: surfaces again, flagged delivered, dedup set preserved, result NOT re-delivered.
	assert.equal(store.reopenTask("42"), true);
	const reopened = store.undeliveredTasks();
	assert.equal(reopened.length, 1);
	assert.equal(reopened[0]?.taskId, "42");
	assert.equal(reopened[0]?.delivered, true);
	assert.deepEqual(store.forwardedReplyIds("42"), ["10"]);
	// Still counted delivered (delivered_at_ms kept), so the result is never sent again.
	assert.equal(store.deliveredCount(), 1);
	assert.equal(store.trackedCount(), 0);

	// Re-opening an unknown task reports no match.
	assert.equal(store.reopenTask("nope"), false);
});

it("an undelivered (never-delivered) task reports delivered = false", () => {
	store.trackTask({ taskId: "7", session: "sess-A", bot: null, text: "x", channel: "work", nowMs: 1 });
	assert.equal(store.undeliveredTasks()[0]?.delivered, false);
});

it("trackedTaskById returns the stored mapping (or undefined), with its delivered flag", () => {
	assert.equal(store.trackedTaskById("42"), undefined);
	store.trackTask({ taskId: "42", session: "sess-A", bot: "grok", text: "do it", channel: "work/p", nowMs: 1 });
	const row = store.trackedTaskById("42");
	assert.equal(row?.session, "sess-A");
	assert.equal(row?.bot, "grok");
	assert.equal(row?.delivered, false);
	store.markDelivered("42", 9);
	assert.equal(store.trackedTaskById("42")?.delivered, true);
});

it("tracking the same id again updates its mapping, not duplicates it", () => {
	store.trackTask({ taskId: "42", session: "sess-A", bot: null, text: "v1", channel: "work", nowMs: 1 });
	store.trackTask({ taskId: "42", session: "sess-A2", bot: "grok", text: "v2", channel: "work", nowMs: 2 });
	const pending = store.undeliveredTasks();
	assert.equal(pending.length, 1);
	assert.equal(pending[0]?.session, "sess-A2");
	assert.equal(pending[0]?.text, "v2");
});

it("stores and reads a held claim, overwriting on re-claim", () => {
	assert.equal(store.getClaim("42"), undefined);
	store.saveClaim("42", { epoch: 1, token: "t1", until: "u1" });
	assert.deepEqual(store.getClaim("42"), { epoch: 1, token: "t1", until: "u1" });
	store.saveClaim("42", { epoch: 2, token: "t2", until: "u2" });
	assert.deepEqual(store.getClaim("42"), { epoch: 2, token: "t2", until: "u2" });
});

it("tracks forwarded reply ids per task, deduped and idempotent", () => {
	assert.deepEqual(store.forwardedReplyIds("42"), []);
	store.markReplyForwarded("42", "10", 1);
	store.markReplyForwarded("42", "11", 2);
	// A different task keeps its own set.
	store.markReplyForwarded("43", "10", 3);
	assert.deepEqual(store.forwardedReplyIds("42").sort(), ["10", "11"]);
	assert.deepEqual(store.forwardedReplyIds("43"), ["10"]);
	// Re-marking the same (task, reply) is a no-op.
	store.markReplyForwarded("42", "10", 99);
	assert.deepEqual(store.forwardedReplyIds("42").sort(), ["10", "11"]);
	// Bulk-marking a batch (terminal suppression) unions in the new ids.
	store.markRepliesForwarded("42", ["11", "12", "13"], 5);
	assert.deepEqual(store.forwardedReplyIds("42").sort(), ["10", "11", "12", "13"]);
});

it("roundtrips the doorbell cursor and the last-error marker", () => {
	assert.equal(store.cursor(), undefined);
	store.setCursor("100");
	assert.equal(store.cursor(), "100");

	assert.equal(store.lastError(), null);
	store.setLastError("boom");
	assert.equal(store.lastError(), "boom");
	store.setLastError(null);
	assert.equal(store.lastError(), null);
});

it("tracks a result document per task: idempotent record, pending-retry flag, and counts", () => {
	store.trackTask({ taskId: "42", session: "s", bot: "grok", text: "t", channel: "work", nowMs: 1 });
	store.trackTask({ taskId: "43", session: "s", bot: null, text: "t2", channel: "work", nowMs: 2 });
	// No doc yet.
	assert.equal(store.docIdFor("42"), null);
	assert.equal(store.docCount(), 0);
	// Record one; idempotency key reads back.
	store.recordDoc("42", "doc-42");
	assert.equal(store.docIdFor("42"), "doc-42");
	assert.equal(store.docCount(), 1);
	// A failed create flags the OTHER task pending; a delivered-but-doc-pending task stays in undeliveredTasks.
	store.markDelivered("43", 3);
	store.setDocPending("43");
	const tracked = store.undeliveredTasks().map((t) => t.taskId);
	assert.ok(tracked.includes("43"));
	// Once its doc is recorded, the pending flag clears and it drops out of undeliveredTasks.
	store.recordDoc("43", "doc-43");
	assert.equal(store.docIdFor("43"), "doc-43");
	assert.ok(!store.undeliveredTasks().some((t) => t.taskId === "43"));
	assert.equal(store.docCount(), 2);
	// setDocPending is a no-op once a doc exists: a delivered task that already has its doc stays out of undeliveredTasks.
	store.markDelivered("42", 4);
	store.setDocPending("42");
	assert.ok(!store.undeliveredTasks().some((t) => t.taskId === "42"));
});
