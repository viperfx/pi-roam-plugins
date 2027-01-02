// The timeout watchdog: selecting which pending tasks have waited past the timeout (measured from the last wake),
// the reason / message / request-id helpers, and the idempotent, best-effort sweep orchestration over injected seams.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	buildTimeoutMessage,
	selectTimedOut,
	sweepTimeouts,
	timeoutMsOf,
	timeoutReason,
	timeoutRequestId,
} from "../src/watchdog.ts";
import type { TimeoutCandidate } from "../store.ts";

const candidate = (over: Partial<TimeoutCandidate> = {}): TimeoutCandidate => ({
	taskId: "1",
	session: "sess-A",
	bot: "last30days",
	text: "research X",
	channel: "work/proj",
	nonce: "nonce-1",
	wakedAtMs: 1_000,
	...over,
});

it("timeoutMsOf converts whole minutes to ms and clamps negatives/fractions", () => {
	assert.equal(timeoutMsOf(30), 1_800_000);
	assert.equal(timeoutMsOf(0), 0);
	assert.equal(timeoutMsOf(-5), 0);
	assert.equal(timeoutMsOf(1.9), 60_000);
});

it("selectTimedOut returns only tasks older than the timeout, measured from wakedAtMs", () => {
	const now = 1_000 + 1_800_000; // exactly 30 min after waked
	const fresh = candidate({ taskId: "fresh", wakedAtMs: now - 60_000 });
	const old = candidate({ taskId: "old", wakedAtMs: 1_000 });
	const due = selectTimedOut([fresh, old], now, timeoutMsOf(30));
	assert.deepEqual(
		due.map((c) => c.taskId),
		["old"],
	);
});

it("selectTimedOut is inclusive at exactly the timeout boundary", () => {
	const waked = 5_000;
	const timeoutMs = timeoutMsOf(10);
	assert.equal(selectTimedOut([candidate({ wakedAtMs: waked })], waked + timeoutMs, timeoutMs).length, 1);
	assert.equal(selectTimedOut([candidate({ wakedAtMs: waked })], waked + timeoutMs - 1, timeoutMs).length, 0);
});

it("selectTimedOut disables the watchdog when timeoutMs <= 0", () => {
	assert.equal(selectTimedOut([candidate({ wakedAtMs: 0 })], 9_999_999, 0).length, 0);
});

it("timeoutReason names the bot and the minutes, pluralizing", () => {
	assert.equal(timeoutReason("last30days", timeoutMsOf(30)), "No response from bot last30days within 30 minutes.");
	assert.equal(timeoutReason(null, timeoutMsOf(1)), "No response from the bot within 1 minute.");
});

it("buildTimeoutMessage quotes the task and tells the agent how to recover", () => {
	const msg = buildTimeoutMessage({ taskId: "7", bot: "scout", taskText: "find Y", timeoutMs: timeoutMsOf(20) });
	assert.match(msg, /Board task #7 \(bot=scout\) timed out — no result after 20 minutes\./);
	assert.match(msg, /Task: find Y/);
	assert.match(msg, /reply_to_task/);
	assert.match(msg, /ping_bot/);
});

it("timeoutRequestId is stable per round key and differs across rounds", () => {
	assert.equal(timeoutRequestId("3", "nonce-a"), timeoutRequestId("3", "nonce-a"));
	assert.notEqual(timeoutRequestId("3", "nonce-a"), timeoutRequestId("3", "nonce-b"));
	assert.match(timeoutRequestId("3", "nonce-a"), /^board-timeout-3-[0-9a-f]{12}$/);
});

it("sweepTimeouts claims, notifies, and refreshes once per due task", async () => {
	const now = 10_000_000;
	const due = [
		candidate({ taskId: "a", channel: "c1", wakedAtMs: 0 }),
		candidate({ taskId: "b", channel: "c1", wakedAtMs: 0 }),
		candidate({ taskId: "fresh", channel: "c2", wakedAtMs: now - 1_000 }),
	];
	const recorded: string[] = [];
	const sent: string[] = [];
	const refreshed: string[] = [];
	const result = await sweepTimeouts({
		candidates: due,
		nowMs: now,
		timeoutMs: timeoutMsOf(30),
		deps: {
			recordTimeout: (id) => {
				recorded.push(id);
				return true;
			},
			send: async ({ requestId }) => {
				sent.push(requestId);
			},
			refresh: (channel) => refreshed.push(channel),
		},
	});
	assert.deepEqual(recorded, ["a", "b"]);
	assert.equal(sent.length, 2);
	assert.deepEqual(refreshed, ["c1"]); // the fresh task (c2) never timed out, so its channel is untouched
	assert.deepEqual(result, { timedOut: 2, notified: 2 });
});

it("sweepTimeouts skips sending when the store already claimed the task (idempotent)", async () => {
	let sends = 0;
	const result = await sweepTimeouts({
		candidates: [candidate({ taskId: "a", wakedAtMs: 0 })],
		nowMs: 9_999_999,
		timeoutMs: timeoutMsOf(10),
		deps: {
			recordTimeout: () => false, // another sweep / a late result already closed it
			send: async () => {
				sends++;
			},
			refresh: () => {},
		},
	});
	assert.equal(sends, 0);
	assert.deepEqual(result, { timedOut: 0, notified: 0 });
});

it("sweepTimeouts counts a task timed out even when the notice delivery throws", async () => {
	const result = await sweepTimeouts({
		candidates: [candidate({ taskId: "a", wakedAtMs: 0 })],
		nowMs: 9_999_999,
		timeoutMs: timeoutMsOf(10),
		deps: {
			recordTimeout: () => true,
			send: async () => {
				throw new Error("session gone");
			},
			refresh: () => {},
		},
	});
	assert.deepEqual(result, { timedOut: 1, notified: 0 });
});
