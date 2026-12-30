// The deliver-back half: terminal-state detection, the delivered message shape, and the fail-open reconcile loop
// (task -> origin session mapping, delivering only terminal tasks, marking delivered only after a successful send).

import assert from "node:assert/strict";
import { it } from "node:test";
import type { BoardTaskDetail } from "../src/client.ts";
import {
	buildDeliveryMessage,
	isTerminalState,
	reconcileDeliveries,
	type SendArgs,
	type TrackedTask,
} from "../src/deliver.ts";

const tracked = (over: Partial<TrackedTask> = {}): TrackedTask => ({
	taskId: "42",
	session: "sess-A",
	bot: "grok",
	text: "research X",
	...over,
});

const detail = (over: Partial<BoardTaskDetail> = {}): BoardTaskDetail => ({
	id: "42",
	channel: "work",
	text: "research X",
	thread: "t",
	labels: {},
	createdAt: "d",
	state: "completed",
	result: "found it",
	reason: null,
	epoch: 1,
	replies: [],
	...over,
});

it("recognizes terminal states only", () => {
	assert.ok(isTerminalState("completed"));
	assert.ok(isTerminalState("failed"));
	assert.ok(isTerminalState("canceled"));
	assert.ok(!isTerminalState("open"));
	assert.ok(!isTerminalState("claimed"));
	assert.ok(!isTerminalState("waiting"));
});

it("builds a completion message with the task, result, and replies", () => {
	const text = buildDeliveryMessage({
		task: tracked(),
		detail: detail({ replies: [{ id: "6", text: "the answer", author: "a", createdAt: "d" }] }),
	});
	assert.match(text, /Board task #42 \(bot=grok\) completed/);
	assert.match(text, /Task: research X/);
	assert.match(text, /Result: found it/);
	assert.match(text, /Replies:/);
	assert.match(text, /the answer/);
});

it("builds a failure message with the reason", () => {
	const text = buildDeliveryMessage({
		task: tracked(),
		detail: detail({ state: "failed", result: null, reason: "blew up" }),
	});
	assert.match(text, /failed/);
	assert.match(text, /Reason: blew up/);
});

it("delivers only terminal tasks, maps each to its origin session, and marks it delivered", async () => {
	const sends: SendArgs[] = [];
	const marked: string[] = [];
	const details: Record<string, BoardTaskDetail> = {
		"1": detail({ id: "1", state: "completed", result: "r1" }),
		"2": detail({ id: "2", state: "open" }),
		"3": detail({ id: "3", state: "failed", result: null, reason: "x" }),
	};
	const deliveredIds = await reconcileDeliveries({
		tracked: [
			tracked({ taskId: "1", session: "sess-1" }),
			tracked({ taskId: "2", session: "sess-2" }),
			tracked({ taskId: "3", session: "sess-3" }),
		],
		fetchDetail: async (id) => details[id] as BoardTaskDetail,
		send: async (a) => {
			sends.push(a);
		},
		markDelivered: (id) => marked.push(id),
	});
	assert.deepEqual(deliveredIds, ["1", "3"]);
	assert.deepEqual(marked, ["1", "3"]);
	assert.equal(sends.length, 2);
	assert.equal(sends[0]?.session, "sess-1");
	assert.equal(sends[0]?.requestId, "board-result-1");
	assert.equal(sends[1]?.session, "sess-3");
});

it("fails open: a fetch that throws leaves that task undelivered and does not block the others", async () => {
	const marked: string[] = [];
	const deliveredIds = await reconcileDeliveries({
		tracked: [tracked({ taskId: "bad" }), tracked({ taskId: "good", session: "sess-G" })],
		fetchDetail: async (id) => {
			if (id === "bad") throw new Error("read failed");
			return detail({ id: "good" });
		},
		send: async () => {},
		markDelivered: (id) => marked.push(id),
	});
	assert.deepEqual(deliveredIds, ["good"]);
	assert.deepEqual(marked, ["good"]);
});

it("fails open: a send that throws is NOT marked delivered (retried next pass)", async () => {
	const marked: string[] = [];
	const deliveredIds = await reconcileDeliveries({
		tracked: [tracked({ taskId: "1" })],
		fetchDetail: async () => detail(),
		send: async () => {
			throw new Error("session busy");
		},
		markDelivered: (id) => marked.push(id),
	});
	assert.deepEqual(deliveredIds, []);
	assert.deepEqual(marked, []);
});
