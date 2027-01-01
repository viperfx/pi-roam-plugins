// The native result-callback decision + helpers: nonce minting/compare, callback-URL building, and the pure
// `decideNativeResult` (unknown task -> 404, malformed body -> 400, bad/used nonce -> 401, valid -> deliver once), plus
// the shape of the delivered message and its idempotent requestId. No I/O: the store view is a plain object.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	buildNativeDeliveryMessage,
	callbackUrlFor,
	decideNativeResult,
	deliveryRequestId,
	mintNonce,
	nonceMatches,
	processNativeResult,
} from "../src/native.ts";
import type { NativeTask } from "../store.ts";

/** A tracked task's native view, with sensible defaults overridden per test. */
function tracked(over: Partial<NativeTask> = {}): NativeTask {
	return {
		session: "sess-A",
		bot: "last30days",
		text: "research X",
		channel: "work/proj",
		nonce: "good-nonce",
		used: false,
		delivered: false,
		...over,
	};
}

it("mintNonce returns a long, URL-safe, unique token each time", () => {
	const a = mintNonce();
	const b = mintNonce();
	assert.notEqual(a, b);
	assert.ok(a.length >= 32, "nonce should be long");
	assert.match(a, /^[A-Za-z0-9_-]+$/, "nonce should be URL-safe base64 (no padding)");
});

it("nonceMatches is a length-safe constant-time compare", () => {
	assert.equal(nonceMatches("abc", "abc"), true);
	assert.equal(nonceMatches("abc", "abd"), false);
	assert.equal(nonceMatches("abc", "abcd"), false);
	assert.equal(nonceMatches(null, "abc"), false);
	assert.equal(nonceMatches("abc", ""), false);
	// A non-string presented value never throws.
	assert.equal(nonceMatches("abc", undefined as unknown as string), false);
});

it("callbackUrlFor builds <base>/x/viperfx.board/result/<taskId>, trimming a trailing slash", () => {
	assert.equal(
		callbackUrlFor("https://forge.tail87a29.ts.net", "42"),
		"https://forge.tail87a29.ts.net/x/viperfx.board/result/42",
	);
	assert.equal(
		callbackUrlFor("https://forge.tail87a29.ts.net/", "42"),
		"https://forge.tail87a29.ts.net/x/viperfx.board/result/42",
	);
});

it("refuses an unknown (untracked) task with 404", () => {
	const d = decideNativeResult({ taskId: "42", body: { nonce: "good-nonce", result: "done" }, tracked: undefined });
	assert.deepEqual(d, { kind: "refuse", status: 404 });
});

it("refuses a tracked task that never had a nonce issued with 404", () => {
	const d = decideNativeResult({
		taskId: "42",
		body: { nonce: "anything", result: "done" },
		tracked: tracked({ nonce: null }),
	});
	assert.deepEqual(d, { kind: "refuse", status: 404 });
});

it("refuses a malformed body with 400 (missing nonce, or not exactly one of result/error)", () => {
	const base = { taskId: "42", tracked: tracked() } as const;
	assert.deepEqual(decideNativeResult({ ...base, body: { result: "done" } }), { kind: "refuse", status: 400 });
	assert.deepEqual(decideNativeResult({ ...base, body: { nonce: "good-nonce" } }), { kind: "refuse", status: 400 });
	assert.deepEqual(decideNativeResult({ ...base, body: { nonce: "good-nonce", result: "", error: "" } }), {
		kind: "refuse",
		status: 400,
	});
	assert.deepEqual(decideNativeResult({ ...base, body: { nonce: "good-nonce", result: "a", error: "b" } }), {
		kind: "refuse",
		status: 400,
	});
});

it("refuses a wrong or already-used nonce with 401 (no leak of which)", () => {
	assert.deepEqual(
		decideNativeResult({ taskId: "42", body: { nonce: "WRONG", result: "done" }, tracked: tracked() }),
		{ kind: "refuse", status: 401 },
	);
	assert.deepEqual(
		decideNativeResult({
			taskId: "42",
			body: { nonce: "good-nonce", result: "done" },
			tracked: tracked({ used: true }),
		}),
		{ kind: "refuse", status: 401 },
	);
});

it("delivers once on a valid nonce with a result (completed)", () => {
	const d = decideNativeResult({
		taskId: "42",
		body: { nonce: "good-nonce", taskId: "42", result: "  the findings  " },
		tracked: tracked(),
	});
	assert.equal(d.kind, "deliver");
	if (d.kind !== "deliver") return;
	assert.equal(d.session, "sess-A");
	assert.equal(d.state, "completed");
	assert.equal(d.resultText, "the findings");
	// Idempotency key: round-scoped (a hash of the issued nonce), so a follow-up round delivers a distinct message.
	assert.equal(d.requestId, deliveryRequestId("42", "good-nonce"));
	assert.match(d.requestId, /^board-result-42-[0-9a-f]{12}$/);
	assert.match(d.text, /Board task #42 \(bot=last30days\) completed\./);
	assert.match(d.text, /Task: research X/);
	assert.match(d.text, /Result: the findings/);
});

it("delivers a failure on a valid nonce with an error (failed)", () => {
	const d = decideNativeResult({
		taskId: "42",
		body: { nonce: "good-nonce", error: "could not reach the source" },
		tracked: tracked(),
	});
	assert.equal(d.kind, "deliver");
	if (d.kind !== "deliver") return;
	assert.equal(d.state, "failed");
	assert.equal(d.resultText, "could not reach the source");
	assert.match(d.text, /failed\./);
	assert.match(d.text, /Reason: could not reach the source/);
});

/** A fake store/deliver set over a single task, recording sends and enforcing single-use consume. */
function fakeDeps(initial: NativeTask | undefined) {
	let task = initial;
	const sends: { session: string; text: string; requestId: string }[] = [];
	const delivered: string[] = [];
	return {
		sends,
		delivered,
		set: (t: NativeTask | undefined) => {
			task = t;
		},
		throwOnSend: false as boolean,
		get deps() {
			return {
				lookup: () => task,
				send: async (a: { session: string; text: string; requestId: string }) => {
					if (this.throwOnSend) throw new Error("session busy");
					sends.push(a);
				},
				consume: (_id: string) => {
					if (!task || task.used) return false;
					task = { ...task, used: true };
					return true;
				},
				record: (id: string, _state: "completed" | "failed", _text: string) => {
					if (task) task = { ...task, delivered: true };
					delivered.push(id);
				},
			};
		},
	};
}

it("processNativeResult: a valid nonce delivers once and consumes the nonce", async () => {
	const f = fakeDeps(tracked());
	const out = await processNativeResult({
		taskId: "42",
		body: { nonce: "good-nonce", result: "the findings" },
		deps: f.deps,
	});
	assert.equal(out.status, 200);
	assert.equal(out.delivered, true);
	assert.equal(f.sends.length, 1);
	assert.match(f.sends[0]?.requestId ?? "", /^board-result-42-[0-9a-f]{12}$/);
	assert.deepEqual(f.delivered, ["42"]);
});

it("processNativeResult: a bad nonce delivers nothing and answers 401", async () => {
	const f = fakeDeps(tracked());
	const out = await processNativeResult({ taskId: "42", body: { nonce: "WRONG", result: "x" }, deps: f.deps });
	assert.equal(out.status, 401);
	assert.equal(out.delivered, false);
	assert.equal(f.sends.length, 0);
	assert.deepEqual(f.delivered, []);
});

it("processNativeResult: an unknown task answers 404 and delivers nothing", async () => {
	const f = fakeDeps(undefined);
	const out = await processNativeResult({ taskId: "42", body: { nonce: "good-nonce", result: "x" }, deps: f.deps });
	assert.equal(out.status, 404);
	assert.equal(f.sends.length, 0);
});

it("processNativeResult is single-use: a replayed callback is refused 401 and does not re-deliver", async () => {
	const f = fakeDeps(tracked());
	const first = await processNativeResult({ taskId: "42", body: { nonce: "good-nonce", result: "x" }, deps: f.deps });
	assert.equal(first.status, 200);
	const second = await processNativeResult({ taskId: "42", body: { nonce: "good-nonce", result: "x" }, deps: f.deps });
	assert.equal(second.status, 401);
	assert.equal(f.sends.length, 1, "the result is delivered exactly once");
});

it("processNativeResult: when send throws, nothing is consumed or delivered (retryable)", async () => {
	const f = fakeDeps(tracked());
	f.throwOnSend = true;
	await assert.rejects(
		processNativeResult({ taskId: "42", body: { nonce: "good-nonce", result: "x" }, deps: f.deps }),
		/session busy/,
	);
	assert.equal(f.delivered.length, 0);
	// The nonce is still valid: a retry now succeeds and delivers.
	f.throwOnSend = false;
	const retry = await processNativeResult({ taskId: "42", body: { nonce: "good-nonce", result: "x" }, deps: f.deps });
	assert.equal(retry.status, 200);
	assert.equal(f.sends.length, 1);
});

it("buildNativeDeliveryMessage omits the bot tag when there is no bot", () => {
	const text = buildNativeDeliveryMessage({
		taskId: "7",
		bot: null,
		taskText: "do it",
		state: "completed",
		resultText: "ok",
	});
	assert.match(text, /Board task #7 completed\./);
	assert.ok(!text.includes("bot="));
});
