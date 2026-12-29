import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { runOutboundBatch } from "./batch.server.ts";
import { prepareDraftPin } from "./draft.server.ts";
import { sendNodeHttp } from "./transport.server.ts";

const items = [
	{ method: "GET", path: "/status", label: "status" },
	{ method: "GET", path: "/summary", label: "summary" },
	{ method: "GET", path: "/version", label: null },
];
const batch = {
	service: "Example",
	limits: { deadlineMs: 100_000, aggregateBytes: 16, maxWaitMs: 100 },
	pauseMs: 0,
	throttleMs: 0,
	retries: 1,
	retryDelayMs: 40,
	backoffFactor: 2,
	failFast: false,
	describeError: () => undefined,
};

test("drops late success but accounts for the dispatched item", async () => {
	let now = 0;
	const outcome = await runOutboundBatch(items, {
		...batch,
		now: () => now,
		dispatch: async (_item, attempt) => {
			attempt.onDispatch();
			now = batch.limits.deadlineMs;
			return { body: "ready" };
		},
	});
	assert.equal(outcome.attemptedCount, 1);
	assert.equal(outcome.skippedCount, 2);
	assert.equal(outcome.results[0]?.attemptCount, 1);
	assert.equal(outcome.results[0]?.response, undefined);
	assert.match(outcome.results[0]?.error?.message ?? "", /deadline/);
});

test("expiry before a dispatch leaves the item skipped", async () => {
	let now = 0;
	const outcome = await runOutboundBatch(items, {
		...batch,
		now: () => now,
		dispatch: async (_item, attempt) => {
			now = batch.limits.deadlineMs;
			attempt.onDispatch();
			assert.fail("dispatch passed the deadline");
		},
	});
	assert.equal(outcome.attemptedCount, 0);
	assert.equal(outcome.skippedCount, 3);
	assert.equal(outcome.stoppedEarly, true);
});

test("expiry before a retry keeps the original dispatch in the partial result", async () => {
	let now = 0;
	const outcome = await runOutboundBatch(items, {
		...batch,
		now: () => now,
		dispatch: async (_item, attempt) => {
			attempt.onDispatch();
			throw new Error("Temporary failure");
		},
		describeError: () => {
			now = batch.limits.deadlineMs;
			return { message: "Temporary failure", retriable: true };
		},
	});
	assert.equal(outcome.attemptedCount, 1);
	assert.equal(outcome.results[0]?.attemptCount, 1);
	assert.equal(outcome.skippedCount, 2);
	assert.match(outcome.results[0]?.error?.message ?? "", /deadline/);
});

test("retains only projected successes within the serialized body budget", async () => {
	const outcome = await runOutboundBatch(items, {
		...batch,
		dispatch: async (_item, attempt) => {
			attempt.onDispatch();
			return { body: "Ålesund" }; // Ten serialized UTF-8 bytes, including quotes.
		},
	});
	assert.equal(outcome.successCount, 1);
	assert.equal(outcome.failureCount, 1);
	assert.equal(outcome.attemptedCount, 2);
	assert.equal(outcome.skippedCount, 1);
	assert.equal(outcome.results[1]?.response, undefined);
	assert.match(outcome.results[1]?.error?.message ?? "", /aggregate response cap/);
});

test("a direct pinned request preserves its URL and drops a refusal body", async (t) => {
	const url = new URL("http://service.example/status");
	const pin = await prepareDraftPin(url, "Destination refused", undefined, (_, __, reply) => {
		reply(null, [{ address: "8.8.8.8", family: 4 }]);
	});
	const res = Object.assign(new EventEmitter(), { statusCode: 307 });
	const client = Object.assign(new EventEmitter(), {
		end: () => queueMicrotask(() => callback(res)),
		destroy: t.mock.fn(),
	});
	let callback: (response: typeof res) => void;
	const request = t.mock.method(
		http,
		"request",
		(original: URL, options: http.RequestOptions, onResponse: (response: typeof res) => void) => {
			assert.equal(original.href, url.href);
			assert.equal(options.agent, false);
			assert.equal(options.lookup, pin.lookup);
			callback = onResponse;
			return client;
		},
	);
	const result = await sendNodeHttp(
		{
			method: "GET",
			url: url.href,
			draftPin: pin,
			headers: {},
			allowInsecureTls: false,
			timeoutMs: 250,
		},
		{
			accepts: (status) => status === 200,
			maxBytes: 128,
			tooLarge: () => new Error("Body too large"),
			timedOut: () => new Error("Timed out"),
		},
	);
	assert.equal(result.status, 307);
	assert.equal(result.bytes.length, 0);
	assert.equal(res.listenerCount("data"), 0);
	assert.equal(client.destroy.mock.callCount(), 1);
	assert.equal(request.mock.callCount(), 1);
});
