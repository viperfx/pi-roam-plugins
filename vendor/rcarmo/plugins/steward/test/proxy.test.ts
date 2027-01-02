import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_BUFFERED_BYTES, ProxyStore, sanitizeOptions, secretsOfAuth } from "../proxy.ts";
import type { StewardWireEvent } from "../wire.ts";

const KEY = "sk-live-SECRETKEY123456";

describe("worker-visible payloads carry no credentials", () => {
	test("options allowlist drops credentials, callbacks and untrusted provider continuation keys", () => {
		const out = sanitizeOptions({
			apiKey: KEY,
			headers: { authorization: `Bearer ${KEY}` },
			env: { OPENAI_API_KEY: KEY },
			signal: {},
			sessionId: "untrusted-provider-session",
			identity: { session: "other-session" },
			metadata: { user_id: "other-user" },
			samplingParams: { model: "masked-model" },
			thinkingBudgets: { low: 128, medium: -10, high: Infinity },
			maxRetries: 100,
			onPayload: () => {},
			onResponse: () => {},
			temperature: 0.5,
			maxTokens: 100,
			reasoning: "high",
			unknownField: KEY,
		});
		assert.deepEqual(out, { temperature: 0.5, maxTokens: 100, reasoning: "high", thinkingBudgets: { low: 128 } });
		assert.ok(!JSON.stringify(out).includes(KEY));
	});

	test("collects all synthetic credential values, including short tokens and the resolved endpoint", () => {
		assert.deepEqual(
			secretsOfAuth({
				auth: {
					apiKey: KEY,
					headers: { "x-key": "xy", other: "", Authorization: "Bearer token-fixture" },
					baseUrl: "https://example.invalid",
				},
				env: { FIXTURE: "q" },
			}),
			[KEY, "https://example.invalid", "xy", "Bearer token-fixture", "token-fixture", "q"],
		);
	});
});

describe("ProxyStore", () => {
	test("owner binding: other session or steward cannot read a request", async () => {
		const store = new ProxyStore();
		const request = store.create("r1", "meta-a", "session-1");
		store.push(request, { type: "start" });
		assert.equal(store.get("r1", "meta-a", "session-2"), undefined);
		assert.equal(store.get("r1", "meta-b", "session-1"), undefined);
		assert.equal(store.get("r1", "meta-a", "session-1"), request);
		const page = await store.poll(request, 0, 10);
		assert.deepEqual(page.events, [{ type: "start" }]);
		assert.equal(page.nextCursor, 1);
		assert.equal(page.done, false);
		store.finish(request);
		const tail = await store.poll(request, 1, 10);
		assert.deepEqual(tail, { events: [], nextCursor: 1, done: true });
	});

	test("long poll wakes on push and drains the buffer", async () => {
		const store = new ProxyStore();
		const request = store.create("r2", "meta", "session");
		const polling = store.poll(request, 0, 5_000);
		setTimeout(() => store.push(request, { type: "block", block: { kind: "text", text: "hi" } }), 20);
		const page = await polling;
		assert.equal(page.events.length, 1);
		assert.equal(request.bufferedBytes, 0);
		assert.equal(request.events.length, 0);
	});

	test("overflow refuses the event, and terminating wakes the worker with a bounded error", async () => {
		const store = new ProxyStore();
		const request = store.create("r3", "meta", "session");
		const waiting = store.poll(request, 0);
		assert.equal(
			store.push(request, { type: "block", block: { kind: "text", text: "a".repeat(MAX_BUFFERED_BYTES) } }),
			false,
		);
		assert.equal(request.bufferedBytes, 0);
		const error: Extract<StewardWireEvent, { type: "error" }> = { type: "error", reason: "error" };
		store.fail(request, error);
		assert.equal(request.controller.signal.aborted, true);
		assert.deepEqual(await waiting, { events: [error], nextCursor: 1, done: true });
		assert.equal(store.push(request, { type: "start" }), false);
		assert.equal(store.activeTotal(), 1, "ending delivery does not release the native worker slot");
		store.finish(request);
		assert.equal(store.activeTotal(), 0);
	});

	test("a request cannot hold multiple pending polls and close wakes the owner", async () => {
		const store = new ProxyStore();
		const request = store.create("r3", "meta", "session");
		const waiting = store.poll(request, 0);
		await assert.rejects(store.poll(request, 0), /unexpected stream poll/);
		await assert.rejects(store.poll(request, 1), /unexpected stream poll/);
		store.close();
		assert.equal(request.controller.signal.aborted, true);
		assert.equal(store.size, 0);
		assert.deepEqual(await waiting, { events: [], nextCursor: 0, done: true });
	});

	test("sweep aborts idle requests and forgets finished ones", () => {
		const store = new ProxyStore();
		const idle = store.create("r4", "meta", "session", 0);
		const done = store.create("r5", "meta", "session", 0);
		store.finish(done);
		done.doneAt = 0;
		const dropped = store.sweep(Date.now());
		assert.deepEqual(dropped.sort(), ["r4", "r5"]);
		assert.equal(idle.controller.signal.aborted, true);
		assert.equal(store.size, 0);
		assert.equal(store.activeTotal(), 1, "deadline does not release a slot while teardown runs");
		store.finish(idle);
		assert.equal(store.activeTotal(), 0);
	});

	test("active counts are per session", () => {
		const store = new ProxyStore();
		store.create("a", "meta", "s1");
		store.create("b", "meta", "s1");
		const done = store.create("c", "meta", "s2");
		store.finish(done);
		assert.equal(store.activeFor("s1"), 2);
		assert.equal(store.activeTotal(), 2);
	});
});
