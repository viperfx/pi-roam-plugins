import assert from "node:assert/strict";
import { test } from "node:test";
import { acquireWatch } from "../updates.ts";

test("a native watcher that opens after its startup was aborted is stopped exactly once", async () => {
	const controller = new AbortController();
	const opened = Promise.withResolvers<string>();
	const stopped = Promise.withResolvers<void>();
	let closes = 0;
	const attempt = acquireWatch(
		() => opened.promise,
		async () => {
			throw new Error("an expired startup must not check or publish the handle");
		},
		async (handle) => {
			assert.equal(handle, "watch handle");
			closes++;
			stopped.resolve();
		},
		controller.signal,
	);
	controller.abort(new Error("startup expired"));
	await assert.rejects(attempt, /startup expired/);
	opened.resolve("watch handle");
	await stopped.promise;
	assert.equal(closes, 1);
});

test("lease loss closes a received watcher once even while its recheck is pending", async () => {
	const controller = new AbortController();
	const checking = Promise.withResolvers<void>();
	const allowed = Promise.withResolvers<boolean>();
	const stopped = Promise.withResolvers<void>();
	let closes = 0;
	const attempt = acquireWatch(
		async () => "watch handle",
		() => {
			checking.resolve();
			return allowed.promise;
		},
		async () => {
			closes++;
			stopped.resolve();
		},
		controller.signal,
	);
	await checking.promise;
	controller.abort(new Error("lease expired"));
	await assert.rejects(attempt, /lease expired/);
	await stopped.promise;
	allowed.resolve(true);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(closes, 1);
});
