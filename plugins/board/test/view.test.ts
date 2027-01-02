// The pure view-shaping helpers for the Board pane: `toProjectRow` (stored task -> slim row + `isMine`),
// `groupProjectTasks` (bucket into Ready / Claimed / Done with the documented ordering), `snippet`, `groupOf`,
// `isTerminal` and `formatDuration`. No server or SQLite is touched.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { StoredTaskView } from "../src/view.ts";
import {
	formatDuration,
	groupOf,
	groupProjectTasks,
	isStalePending,
	isTerminal,
	type ProjectTaskRow,
	SNIPPET_MAX,
	snippet,
	toProjectRow,
} from "../src/view.ts";

/** A stored task with sensible defaults; override per case. */
function task(over: Partial<StoredTaskView> = {}): StoredTaskView {
	return {
		id: "t1",
		channel: "work/pi-roam-plugins",
		text: "do the thing",
		state: "pending",
		bot: null,
		result: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		session: "sess-1",
		...over,
	};
}

it("toProjectRow maps the slim fields and the bot", () => {
	const row = toProjectRow(task({ bot: "grok" }), "sess-1");
	assert.equal(row.id, "t1");
	assert.equal(row.channel, "work/pi-roam-plugins");
	assert.equal(row.text, "do the thing");
	assert.equal(row.state, "pending");
	assert.equal(row.bot, "grok");
	assert.equal(row.claimUntil, null);
	assert.equal(row.resultSnippet, null);
	assert.equal(row.isMine, true);
});

it("toProjectRow: bot is null when absent", () => {
	assert.equal(toProjectRow(task(), "sess-1").bot, null);
});

it("toProjectRow isMine: true only when this session delegated the task", () => {
	assert.equal(toProjectRow(task({ session: "sess-1" }), "sess-1").isMine, true);
	assert.equal(toProjectRow(task({ session: "sess-2" }), "sess-1").isMine, false);
	// A blank stored session or a blank viewing session is never "mine".
	assert.equal(toProjectRow(task({ session: "" }), "sess-1").isMine, false);
	assert.equal(toProjectRow(task({ session: "sess-1" }), "  ").isMine, false);
});

it("toProjectRow snippet: result text once terminal, nothing while pending", () => {
	assert.equal(toProjectRow(task({ state: "completed", result: "  all   green  " }), "s").resultSnippet, "all green");
	assert.equal(toProjectRow(task({ state: "failed", result: "flaky test" }), "s").resultSnippet, "flaky test");
	// A pending task shows no outcome even if a (stale) result is present.
	assert.equal(toProjectRow(task({ state: "pending", result: "partial" }), "s").resultSnippet, null);
});

it("snippet collapses whitespace and cuts to SNIPPET_MAX with an ellipsis", () => {
	assert.equal(snippet(""), null);
	assert.equal(snippet("   "), null);
	assert.equal(snippet(null), null);
	assert.equal(snippet("a\n\n  b   c"), "a b c");
	const long = "x".repeat(SNIPPET_MAX + 50);
	const cut = snippet(long);
	assert.ok(cut?.endsWith("…"));
	assert.equal(cut?.length, SNIPPET_MAX + 1);
});

it("toProjectRow carries the saved-document id and workspace through (null when absent)", () => {
	assert.deepEqual([toProjectRow(task(), "s").docId, toProjectRow(task(), "s").docWorkspace], [null, null]);
	const withDoc = toProjectRow(task({ docId: "doc-7", docWorkspace: "ws-7" }), "s");
	assert.equal(withDoc.docId, "doc-7");
	assert.equal(withDoc.docWorkspace, "ws-7");
});

it("groupOf / isTerminal bucket the states (case-insensitive)", () => {
	assert.equal(groupOf("pending"), "pending");
	assert.equal(groupOf("open"), "pending");
	assert.equal(groupOf("completed"), "completed");
	assert.equal(groupOf("done"), "completed");
	assert.equal(groupOf("Failed"), "failed");
	assert.equal(groupOf("cancelled"), "failed");
	assert.equal(isTerminal("pending"), false);
	assert.equal(isTerminal("completed"), true);
	assert.equal(isTerminal("failed"), true);
});

it("groupProjectTasks buckets into pending / completed / failed, each newest-first", () => {
	const row = (id: string, state: string, createdAt: string): ProjectTaskRow => ({
		id,
		channel: "work/x",
		text: id,
		state,
		bot: null,
		claimUntil: null,
		resultSnippet: null,
		createdAt,
		isMine: false,
		docId: null,
		docWorkspace: null,
	});
	const rows = [
		row("p-old", "pending", "2026-01-01T00:00:00.000Z"),
		row("p-new", "pending", "2026-01-03T00:00:00.000Z"),
		row("c-old", "completed", "2026-01-01T00:00:00.000Z"),
		row("c-new", "completed", "2026-01-02T00:00:00.000Z"),
		row("f-new", "failed", "2026-01-04T00:00:00.000Z"),
	];
	const { pending, completed, failed } = groupProjectTasks(rows);
	assert.deepEqual(
		pending.map((r) => r.id),
		["p-new", "p-old"],
	);
	assert.deepEqual(
		completed.map((r) => r.id),
		["c-new", "c-old"],
	);
	assert.deepEqual(
		failed.map((r) => r.id),
		["f-new"],
	);
});

it("isStalePending: only pending, only past the threshold, and off when staleHours is 0", () => {
	const now = Date.parse("2026-01-02T00:00:00.000Z");
	const pending = (createdAt: string): ProjectTaskRow => ({
		id: "x",
		channel: "c",
		text: "t",
		state: "pending",
		bot: null,
		claimUntil: null,
		resultSnippet: null,
		createdAt,
		isMine: false,
		docId: null,
		docWorkspace: null,
	});
	// 25h old vs a 24h threshold -> stale; 1h old -> not.
	assert.equal(isStalePending(pending("2026-01-01T23:00:00.000Z"), now, 24), false);
	assert.equal(isStalePending(pending("2026-01-01T00:00:00.000Z"), now, 12), true);
	// A terminal task is never stale; staleHours <= 0 turns the cue off.
	assert.equal(isStalePending({ ...pending("2026-01-01T00:00:00.000Z"), state: "completed" }, now, 1), false);
	assert.equal(isStalePending(pending("2026-01-01T00:00:00.000Z"), now, 0), false);
});

it("formatDuration: just now under a minute, then m / h / d, clamping a negative span", () => {
	assert.equal(formatDuration(-5), "just now");
	assert.equal(formatDuration(0), "just now");
	assert.equal(formatDuration(59_000), "just now");
	assert.equal(formatDuration(60_000), "1m");
	assert.equal(formatDuration(59 * 60_000), "59m");
	assert.equal(formatDuration(60 * 60_000), "1h");
	assert.equal(formatDuration(23 * 3_600_000), "23h");
	assert.equal(formatDuration(24 * 3_600_000), "1d");
	assert.equal(formatDuration(10 * 24 * 3_600_000), "10d");
});
