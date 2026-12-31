// The deliver-back half: terminal-state detection, the delivered message shape, and the fail-open reconcile loop
// (task -> origin session mapping, delivering only terminal tasks, marking delivered only after a successful send).

import assert from "node:assert/strict";
import { it } from "node:test";
import type { BoardTaskDetail } from "../src/client.ts";
import {
	buildDeliveryMessage,
	buildReplyMessage,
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
	creator: "local:user:viperfx+pi/sess-A",
	claimUntil: null,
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
	const { delivered: deliveredIds } = await reconcileDeliveries({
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
	const { delivered: deliveredIds } = await reconcileDeliveries({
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
	const { delivered: deliveredIds } = await reconcileDeliveries({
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

// ---- reply forwarding (progress) ---------------------------------------------------------------------------------

const reply = (id: string, text: string, author: string, createdAt = "d") => ({ id, text, author, createdAt });

/** An in-memory dedup store standing in for the SQLite forwarded-replies table. */
function makeForwardStore() {
	const handled = new Map<string, Set<string>>();
	return {
		forwardedReplyIds: (taskId: string): string[] => [...(handled.get(taskId) ?? [])],
		markReplyForwarded: (taskId: string, replyId: string) => {
			const set = handled.get(taskId) ?? new Set<string>();
			set.add(replyId);
			handled.set(taskId, set);
		},
		markRepliesHandled: (taskId: string, ids: readonly string[]) => {
			const set = handled.get(taskId) ?? new Set<string>();
			for (const id of ids) set.add(id);
			handled.set(taskId, set);
		},
		handled,
	};
}

const CREATOR = "local:user:viperfx+pi/sess-A";

it("builds a one-line progress message for a forwarded reply", () => {
	const text = buildReplyMessage(
		tracked({ taskId: "7", bot: "grok" }),
		reply("9", "  on it  ", "local:user:viperfx+grok"),
	);
	assert.equal(text, "board #7 · grok: on it");
	// With no bot, falls back to the reply's actor.
	const text2 = buildReplyMessage(tracked({ taskId: "7", bot: null }), reply("9", "hi", "local:user:viperfx+grok"));
	assert.equal(text2, "board #7 · local:user:viperfx+grok: hi");
});

it("forwards a new worker reply once; a re-poll does not re-forward it (dedup)", async () => {
	const store = makeForwardStore();
	const sends: SendArgs[] = [];
	const opts = {
		tracked: [tracked({ taskId: "1", session: "sess-A", bot: "grok" })],
		fetchDetail: async () =>
			detail({
				id: "1",
				state: "open",
				creator: CREATOR,
				replies: [reply("10", "ack, working on it", "local:user:viperfx+grok")],
			}),
		send: async (a: SendArgs) => {
			sends.push(a);
		},
		markDelivered: () => {},
		forwardReplies: true,
		forwardedReplyIds: store.forwardedReplyIds,
		markReplyForwarded: store.markReplyForwarded,
		markRepliesHandled: store.markRepliesHandled,
	};
	const first = await reconcileDeliveries(opts);
	assert.equal(first.forwarded, 1);
	assert.equal(sends.length, 1);
	assert.equal(sends[0]?.session, "sess-A");
	assert.equal(sends[0]?.requestId, "board-reply-1-10");
	assert.equal(sends[0]?.text, "board #1 · grok: ack, working on it");
	// Re-poll: same reply already handled -> not forwarded again.
	const second = await reconcileDeliveries(opts);
	assert.equal(second.forwarded, 0);
	assert.equal(sends.length, 1);
});

it("skips the creator's own replies (only worker/other replies are forwarded)", async () => {
	const store = makeForwardStore();
	const sends: SendArgs[] = [];
	const { forwarded } = await reconcileDeliveries({
		tracked: [tracked({ taskId: "1", session: "sess-A", bot: "grok" })],
		fetchDetail: async () =>
			detail({
				id: "1",
				state: "open",
				creator: CREATOR,
				replies: [reply("10", "my own note", CREATOR), reply("11", "bot progress", "local:user:viperfx+grok")],
			}),
		send: async (a) => {
			sends.push(a);
		},
		markDelivered: () => {},
		forwardReplies: true,
		forwardedReplyIds: store.forwardedReplyIds,
		markReplyForwarded: store.markReplyForwarded,
		markRepliesHandled: store.markRepliesHandled,
	});
	assert.equal(forwarded, 1);
	assert.equal(sends.length, 1);
	assert.equal(sends[0]?.requestId, "board-reply-1-11");
	// The creator's reply is marked handled so it is never re-examined.
	assert.deepEqual([...(store.handled.get("1") ?? [])].sort(), ["10", "11"]);
});

it("on terminal, delivers the result once and does NOT double-forward a concurrent reply", async () => {
	const store = makeForwardStore();
	// An earlier progress reply was already forwarded in a prior cycle.
	store.markReplyForwarded("1", "10");
	const sends: SendArgs[] = [];
	const marked: string[] = [];
	const { delivered, forwarded } = await reconcileDeliveries({
		tracked: [tracked({ taskId: "1", session: "sess-A", bot: "grok" })],
		fetchDetail: async () =>
			detail({
				id: "1",
				state: "completed",
				result: "the final answer",
				creator: CREATOR,
				replies: [
					reply("10", "earlier progress", "local:user:viperfx+grok"),
					reply("12", "here is the result", "local:user:viperfx+grok"),
				],
			}),
		send: async (a) => {
			sends.push(a);
		},
		markDelivered: (id) => marked.push(id),
		forwardReplies: true,
		forwardedReplyIds: store.forwardedReplyIds,
		markReplyForwarded: store.markReplyForwarded,
		markRepliesHandled: store.markRepliesHandled,
	});
	assert.deepEqual(delivered, ["1"]);
	assert.equal(forwarded, 0);
	// Exactly one send: the terminal result, not the concurrent reply #12.
	assert.equal(sends.length, 1);
	assert.equal(sends[0]?.requestId, "board-result-1");
	assert.match(sends[0]?.text ?? "", /the final answer/);
	assert.deepEqual(marked, ["1"]);
	// Every reply on the task is now marked handled (so a later stray cycle never forwards #12).
	assert.deepEqual([...(store.handled.get("1") ?? [])].sort(), ["10", "12"]);
});

it("forwards a NEW follow-up reply on a re-opened (delivered) terminal task once, without re-delivering the result or re-forwarding old replies", async () => {
	const store = makeForwardStore();
	// The task already completed in a prior round: its result was delivered and every reply then present was marked
	// handled (the dedup set carries #10 the result reply, and #11 the owner's own follow-up).
	store.markRepliesHandled("1", ["10", "11"]);
	const sends: SendArgs[] = [];
	const marked: string[] = [];
	const opts = {
		// `delivered: true` marks it a re-opened task (set by reopenTask / surfaced by undeliveredTasks).
		tracked: [tracked({ taskId: "1", session: "sess-A", bot: "grok", delivered: true })],
		fetchDetail: async () =>
			detail({
				id: "1",
				state: "completed",
				result: "the original answer",
				creator: CREATOR,
				replies: [
					reply("10", "the original answer", "local:user:viperfx+grok"),
					reply("11", "any update?", CREATOR),
					reply("12", "here is the revised answer", "local:user:viperfx+grok"),
				],
			}),
		send: async (a: SendArgs) => {
			sends.push(a);
		},
		markDelivered: (id: string) => marked.push(id),
		forwardReplies: true,
		forwardedReplyIds: store.forwardedReplyIds,
		markReplyForwarded: store.markReplyForwarded,
		markRepliesHandled: store.markRepliesHandled,
	};
	const first = await reconcileDeliveries(opts);
	// Result NOT re-delivered (already delivered in the prior round); only the bot's NEW reply #12 forwards.
	assert.deepEqual(first.delivered, []);
	assert.equal(first.forwarded, 1);
	assert.equal(marked.length, 0);
	assert.equal(sends.length, 1);
	assert.equal(sends[0]?.requestId, "board-reply-1-12");
	assert.equal(sends[0]?.text, "board #1 · grok: here is the revised answer");
	// A re-poll forwards nothing new (dedup across cycles); the owner's own reply #11 was never forwarded.
	const second = await reconcileDeliveries(opts);
	assert.equal(second.forwarded, 0);
	assert.equal(sends.length, 1);
});

it("fails open: a getTask that throws does not break reply forwarding of the other tasks", async () => {
	const store = makeForwardStore();
	const sends: SendArgs[] = [];
	const { forwarded } = await reconcileDeliveries({
		tracked: [
			tracked({ taskId: "bad", session: "sess-X" }),
			tracked({ taskId: "ok", session: "sess-A", bot: "grok" }),
		],
		fetchDetail: async (id) => {
			if (id === "bad") throw new Error("read failed");
			return detail({
				id: "ok",
				state: "open",
				creator: CREATOR,
				replies: [reply("20", "progress", "local:user:viperfx+grok")],
			});
		},
		send: async (a) => {
			sends.push(a);
		},
		markDelivered: () => {},
		forwardReplies: true,
		forwardedReplyIds: store.forwardedReplyIds,
		markReplyForwarded: store.markReplyForwarded,
		markRepliesHandled: store.markRepliesHandled,
	});
	assert.equal(forwarded, 1);
	assert.equal(sends.length, 1);
	assert.equal(sends[0]?.requestId, "board-reply-ok-20");
});

it("fails open: a send that throws leaves the reply unhandled (retried next pass)", async () => {
	const store = makeForwardStore();
	const opts = {
		tracked: [tracked({ taskId: "1", session: "sess-A", bot: "grok" })],
		fetchDetail: async () =>
			detail({
				id: "1",
				state: "open",
				creator: CREATOR,
				replies: [reply("30", "progress", "local:user:viperfx+grok")],
			}),
		send: async () => {
			throw new Error("session busy");
		},
		markDelivered: () => {},
		forwardReplies: true,
		forwardedReplyIds: store.forwardedReplyIds,
		markReplyForwarded: store.markReplyForwarded,
		markRepliesHandled: store.markRepliesHandled,
	};
	const { forwarded } = await reconcileDeliveries(opts);
	assert.equal(forwarded, 0);
	assert.deepEqual(store.forwardedReplyIds("1"), []);
});

it("does not forward replies when forwardReplies is off (seams present)", async () => {
	const store = makeForwardStore();
	const sends: SendArgs[] = [];
	const { forwarded } = await reconcileDeliveries({
		tracked: [tracked({ taskId: "1", session: "sess-A", bot: "grok" })],
		fetchDetail: async () =>
			detail({
				id: "1",
				state: "open",
				creator: CREATOR,
				replies: [reply("40", "progress", "local:user:viperfx+grok")],
			}),
		send: async (a) => {
			sends.push(a);
		},
		markDelivered: () => {},
		forwardReplies: false,
		forwardedReplyIds: store.forwardedReplyIds,
		markReplyForwarded: store.markReplyForwarded,
		markRepliesHandled: store.markRepliesHandled,
	});
	assert.equal(forwarded, 0);
	assert.equal(sends.length, 0);
});

// ---- durable result documents -------------------------------------------------------------------------------------

/** An in-memory stand-in for the store's doc columns: id per task + a pending-retry flag. */
function makeDocStore() {
	const docIds = new Map<string, string>();
	const pending = new Set<string>();
	return {
		hasDoc: (taskId: string) => docIds.has(taskId),
		record: (taskId: string, docId: string) => {
			docIds.set(taskId, docId);
			pending.delete(taskId);
		},
		markPending: (taskId: string) => {
			if (!docIds.has(taskId)) pending.add(taskId);
		},
		docIds,
		pending,
	};
}

it("creates one document for a completed task over the threshold, and records its id", async () => {
	const store = makeDocStore();
	const created: string[] = [];
	await reconcileDeliveries({
		tracked: [tracked({ taskId: "1" })],
		fetchDetail: async () => detail({ id: "1", state: "completed", result: "A".repeat(300) }),
		send: async () => {},
		markDelivered: () => {},
		docs: {
			enabled: true,
			minResultChars: 200,
			hasDoc: store.hasDoc,
			create: async (task) => {
				created.push(task.taskId);
				return `doc-${task.taskId}`;
			},
			record: store.record,
			markPending: store.markPending,
		},
	});
	assert.deepEqual(created, ["1"]);
	assert.equal(store.docIds.get("1"), "doc-1");
});

it("does not create a second document on a re-pass once one exists (idempotent)", async () => {
	const store = makeDocStore();
	store.record("1", "doc-1");
	let calls = 0;
	const opts = {
		tracked: [tracked({ taskId: "1", delivered: true })],
		fetchDetail: async () => detail({ id: "1", state: "completed", result: "A".repeat(300) }),
		send: async () => {},
		markDelivered: () => {},
		docs: {
			enabled: true,
			minResultChars: 200,
			hasDoc: store.hasDoc,
			create: async () => {
				calls += 1;
				return "doc-again";
			},
			record: store.record,
			markPending: store.markPending,
		},
	};
	await reconcileDeliveries(opts);
	assert.equal(calls, 0);
	assert.equal(store.docIds.get("1"), "doc-1");
});

it("skips documents for a too-short result, a failed task, and when the feature is off", async () => {
	const store = makeDocStore();
	let calls = 0;
	const mkDocs = (enabled: boolean) => ({
		enabled,
		minResultChars: 200,
		hasDoc: store.hasDoc,
		create: async () => {
			calls += 1;
			return "doc";
		},
		record: store.record,
		markPending: store.markPending,
	});
	await reconcileDeliveries({
		tracked: [tracked({ taskId: "short" }), tracked({ taskId: "failed" })],
		fetchDetail: async (id) =>
			id === "short"
				? detail({ id, state: "completed", result: "tiny" })
				: detail({ id, state: "failed", result: null, reason: "x" }),
		send: async () => {},
		markDelivered: () => {},
		docs: mkDocs(true),
	});
	assert.equal(calls, 0);
	// Feature off: even a long completed result makes no document.
	await reconcileDeliveries({
		tracked: [tracked({ taskId: "long" })],
		fetchDetail: async () => detail({ id: "long", state: "completed", result: "A".repeat(300) }),
		send: async () => {},
		markDelivered: () => {},
		docs: mkDocs(false),
	});
	assert.equal(calls, 0);
});

it("fails open: a create that throws flags the task pending and never breaks delivery", async () => {
	const store = makeDocStore();
	const marked: string[] = [];
	const { delivered } = await reconcileDeliveries({
		tracked: [tracked({ taskId: "1", session: "sess-1" })],
		fetchDetail: async () => detail({ id: "1", state: "completed", result: "A".repeat(300) }),
		send: async () => {},
		markDelivered: (id) => marked.push(id),
		docs: {
			enabled: true,
			minResultChars: 200,
			hasDoc: store.hasDoc,
			create: async () => {
				throw new Error("makeThing failed");
			},
			record: store.record,
			markPending: store.markPending,
		},
	});
	// Delivery still happened despite the doc failure.
	assert.deepEqual(delivered, ["1"]);
	assert.deepEqual(marked, ["1"]);
	// The task is flagged for a retry next pass.
	assert.ok(store.pending.has("1"));
	assert.ok(!store.hasDoc("1"));
});

it("attempts the document for a terminal task that was already delivered (retry after a prior failure)", async () => {
	const store = makeDocStore();
	const created: string[] = [];
	await reconcileDeliveries({
		tracked: [tracked({ taskId: "1", delivered: true })],
		fetchDetail: async () => detail({ id: "1", state: "completed", result: "A".repeat(300) }),
		send: async () => {},
		markDelivered: () => {},
		docs: {
			enabled: true,
			minResultChars: 200,
			hasDoc: store.hasDoc,
			create: async (task) => {
				created.push(task.taskId);
				return `doc-${task.taskId}`;
			},
			record: store.record,
			markPending: store.markPending,
		},
	});
	assert.deepEqual(created, ["1"]);
	assert.equal(store.docIds.get("1"), "doc-1");
});
