import assert from "node:assert/strict";
import { test } from "node:test";
import { relayStewardEvents } from "../relay.ts";

test("cancels the returned request once if abort happened while start was pending", async () => {
	const signal = new AbortController();
	const started = Promise.withResolvers<{ requestId: string }>();
	const cancelled: string[] = [];
	const relay = relayStewardEvents(
		{
			start: () => started.promise,
			poll: async () => assert.fail("an aborted start must not poll"),
			cancel: async (id) => {
				cancelled.push(id);
			},
			receive: () => assert.fail("an aborted start must not emit events"),
		},
		signal.signal,
	);
	signal.abort();
	started.resolve({ requestId: "fixture-request" });
	await assert.rejects(relay, /request aborted/);
	assert.deepEqual(cancelled, ["fixture-request"]);
});

test("cancels an active poll once and does not replay a late page", async () => {
	const signal = new AbortController();
	const polling = Promise.withResolvers<void>();
	const page = Promise.withResolvers<{ events: unknown[]; nextCursor: number; done: boolean }>();
	const cancelled: string[] = [];
	const relay = relayStewardEvents(
		{
			start: async () => ({ requestId: "fixture-request" }),
			poll: () => {
				polling.resolve();
				return page.promise;
			},
			cancel: async (id) => {
				cancelled.push(id);
			},
			receive: () => assert.fail("cancelled events must not be replayed"),
		},
		signal.signal,
	);
	await polling.promise;
	signal.abort();
	page.resolve({ events: ["late"], nextCursor: 1, done: true });
	await assert.rejects(relay, /request aborted/);
	assert.deepEqual(cancelled, ["fixture-request"]);
});

test("refuses an ended poll with no terminal event instead of leaving stream.result pending", async () => {
	const received: unknown[] = [];
	const pipe = {
		start: async () => ({ requestId: "fixture-request" }),
		poll: async () => ({ events: [{ type: "text_delta", delta: "partial" }], nextCursor: 1, done: true }),
		cancel: async () => {},
		receive: (event: unknown) => {
			received.push(event);
			return Boolean(
				event && typeof event === "object" && "type" in event && (event.type === "done" || event.type === "error"),
			);
		},
	};
	await assert.rejects(relayStewardEvents(pipe), /ended without a final result/);
	assert.deepEqual(received, [{ type: "text_delta", delta: "partial" }]);
	for (const type of ["done", "error"]) {
		received.length = 0;
		await relayStewardEvents({ ...pipe, poll: async () => ({ events: [{ type }], nextCursor: 1, done: false }) });
		assert.deepEqual(received, [{ type }]);
	}
});
