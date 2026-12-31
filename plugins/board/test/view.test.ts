// The pure view-shaping helpers for the Board pane (PR3): `toProjectRow` (board task -> slim row + `isMine`),
// `groupProjectTasks` (bucket into Ready / Claimed / Done with the documented ordering), `snippet`, `groupOf`,
// `isTerminal` and `formatDuration`. No server, SQLite or live board is touched.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { BoardTaskView } from "../src/view.ts";
import {
	formatDuration,
	groupOf,
	groupProjectTasks,
	isTerminal,
	type ProjectTaskRow,
	SNIPPET_MAX,
	snippet,
	toProjectRow,
} from "../src/view.ts";

/** A board task with sensible defaults; override per case. */
function task(over: Partial<BoardTaskView> = {}): BoardTaskView {
	return {
		id: "t1",
		channel: "work/pi-roam-plugins",
		text: "do the thing",
		state: "open",
		labels: {},
		result: null,
		reason: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		creator: "",
		claimUntil: null,
		...over,
	};
}

it("toProjectRow maps the slim fields and reads the bot from the label", () => {
	const row = toProjectRow(task({ labels: { bot: "grok", step: "research" } }), "pi/sess-1");
	assert.equal(row.id, "t1");
	assert.equal(row.channel, "work/pi-roam-plugins");
	assert.equal(row.text, "do the thing");
	assert.equal(row.state, "open");
	assert.equal(row.bot, "grok");
	assert.equal(row.claimUntil, null);
	assert.equal(row.resultSnippet, null);
	assert.equal(row.isMine, false);
});

it("toProjectRow: bot is null when the label is absent", () => {
	assert.equal(toProjectRow(task(), "pi/sess-1").bot, null);
});

it("toProjectRow isMine: true only when the creator actor carries this session's profile", () => {
	const mine = toProjectRow(task({ creator: "local:user:viperfx+pi/sess-1" }), "pi/sess-1");
	assert.equal(mine.isMine, true);
	const other = toProjectRow(task({ creator: "local:user:viperfx+pi/sess-2" }), "pi/sess-1");
	assert.equal(other.isMine, false);
	// A blank creator or a blank profile is never "mine".
	assert.equal(toProjectRow(task({ creator: "" }), "pi/sess-1").isMine, false);
	assert.equal(toProjectRow(task({ creator: "local:user:viperfx+pi/sess-1" }), "  ").isMine, false);
});

it("toProjectRow snippet: result for completed, reason for failed, nothing while running", () => {
	assert.equal(
		toProjectRow(task({ state: "completed", result: "  all   green  " }), "pi/s").resultSnippet,
		"all green",
	);
	assert.equal(toProjectRow(task({ state: "failed", reason: "flaky test" }), "pi/s").resultSnippet, "flaky test");
	// A running task shows no outcome even if a (stale) result field is present.
	assert.equal(toProjectRow(task({ state: "claimed", result: "partial" }), "pi/s").resultSnippet, null);
	assert.equal(toProjectRow(task({ state: "open" }), "pi/s").resultSnippet, null);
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

it("groupOf / isTerminal bucket the board states (case-insensitive)", () => {
	assert.equal(groupOf("open"), "ready");
	assert.equal(groupOf("queued"), "ready");
	assert.equal(groupOf("CLAIMED"), "claimed");
	assert.equal(groupOf("completed"), "done");
	assert.equal(groupOf("Failed"), "done");
	assert.equal(groupOf("cancelled"), "done");
	assert.equal(isTerminal("open"), false);
	assert.equal(isTerminal("completed"), true);
	assert.equal(isTerminal("claimed"), false);
});

it("groupProjectTasks buckets and orders: ready oldest-first, claimed/done newest-first", () => {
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
	});
	const rows = [
		row("r-new", "open", "2026-01-02T00:00:00.000Z"),
		row("r-old", "open", "2026-01-01T00:00:00.000Z"),
		row("c-old", "claimed", "2026-01-01T00:00:00.000Z"),
		row("c-new", "claimed", "2026-01-03T00:00:00.000Z"),
		row("d-old", "completed", "2026-01-01T00:00:00.000Z"),
		row("d-new", "failed", "2026-01-04T00:00:00.000Z"),
	];
	const { ready, claimed, done } = groupProjectTasks(rows);
	assert.deepEqual(
		ready.map((r) => r.id),
		["r-old", "r-new"],
	);
	assert.deepEqual(
		claimed.map((r) => r.id),
		["c-new", "c-old"],
	);
	assert.deepEqual(
		done.map((r) => r.id),
		["d-new", "d-old"],
	);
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
