// The synchronous delegate-and-wait primitive: the in-process waiter registry (resolve before/after await, late
// resolve, dispose, multiple waiters), the timeout clamp, and the result mapping (completed/failed/timeout/refusal).

import assert from "node:assert/strict";
import { it } from "node:test";
import { DEFAULT_WAIT_TIMEOUT_MINUTES, MAX_WAIT_TIMEOUT_MINUTES, MIN_WAIT_TIMEOUT_MINUTES } from "../contract.ts";
import { buildRefusalResult, buildWaitResult, resolveWaitTimeoutMs, WaiterRegistry } from "../src/wait.ts";
import type { TerminalOutcome } from "../store.ts";

const completed: TerminalOutcome = { state: "completed", text: "the answer" };
const failed: TerminalOutcome = { state: "failed", text: "it broke" };
const timedOut: TerminalOutcome = { state: "timeout", text: "no reply" };

it("WaiterRegistry resolves a waiter registered before the result", async () => {
	const reg = new WaiterRegistry();
	const { promise } = reg.register("7");
	reg.resolve("7", completed);
	assert.deepEqual(await promise, completed);
});

it("WaiterRegistry resolves even when the result lands before the await", async () => {
	const reg = new WaiterRegistry();
	const { promise } = reg.register("7");
	reg.resolve("7", failed);
	// await only now — the promise already settled synchronously inside resolve
	assert.deepEqual(await promise, failed);
});

it("WaiterRegistry.resolve for an unknown task id is a harmless no-op", () => {
	const reg = new WaiterRegistry();
	assert.doesNotThrow(() => reg.resolve("missing", completed));
	assert.equal(reg.has("missing"), false);
});

it("WaiterRegistry resolves every waiter for one task id, then clears them", () => {
	const reg = new WaiterRegistry();
	const seen: TerminalOutcome[] = [];
	const a = reg.register("7");
	const b = reg.register("7");
	void a.promise.then((o) => seen.push(o));
	void b.promise.then((o) => seen.push(o));
	assert.equal(reg.has("7"), true);
	reg.resolve("7", timedOut);
	assert.equal(reg.has("7"), false);
	// a second resolve finds nothing and changes nothing
	reg.resolve("7", completed);
	return Promise.resolve().then(() => {
		assert.deepEqual(seen, [timedOut, timedOut]);
	});
});

it("WaiterRegistry.dispose removes just one waiter, so a later resolve does not reach it", async () => {
	const reg = new WaiterRegistry();
	let reached = false;
	const { promise, dispose } = reg.register("7");
	void promise.then(() => {
		reached = true;
	});
	dispose();
	assert.equal(reg.has("7"), false);
	reg.resolve("7", completed); // no waiter left → no-op
	await Promise.resolve();
	assert.equal(reached, false);
});

it("WaiterRegistry.dispose leaves the other waiters for the same id intact", async () => {
	const reg = new WaiterRegistry();
	const a = reg.register("7");
	const b = reg.register("7");
	a.dispose();
	assert.equal(reg.has("7"), true);
	let bReached = false;
	void b.promise.then(() => {
		bReached = true;
	});
	reg.resolve("7", completed);
	await Promise.resolve();
	assert.equal(bReached, true);
});

it("resolveWaitTimeoutMs falls back to the default when no minutes are requested", () => {
	assert.equal(resolveWaitTimeoutMs(undefined, 30), DEFAULT_WAIT_TIMEOUT_MINUTES * 60_000);
});

it("resolveWaitTimeoutMs clamps below the minimum and above the maximum", () => {
	assert.equal(resolveWaitTimeoutMs(0, 30), MIN_WAIT_TIMEOUT_MINUTES * 60_000);
	assert.equal(resolveWaitTimeoutMs(-10, 30), MIN_WAIT_TIMEOUT_MINUTES * 60_000);
	assert.equal(resolveWaitTimeoutMs(999, 30), MAX_WAIT_TIMEOUT_MINUTES * 60_000);
});

it("resolveWaitTimeoutMs floors a fractional request and is independent of the watchdog minutes", () => {
	assert.equal(resolveWaitTimeoutMs(3.9, 0), 3 * 60_000);
	assert.equal(resolveWaitTimeoutMs(3, 1), 3 * 60_000);
});

it("buildWaitResult maps a completed outcome to result, and failure/timeout to error", () => {
	assert.deepEqual(buildWaitResult("7", completed), { taskId: "7", state: "completed", result: "the answer" });
	assert.deepEqual(buildWaitResult("7", failed), { taskId: "7", state: "failed", error: "it broke" });
	assert.deepEqual(buildWaitResult("7", timedOut), { taskId: "7", state: "timeout", error: "no reply" });
});

it("buildRefusalResult carries the error and the known bots, with an empty state and no task id", () => {
	assert.deepEqual(buildRefusalResult("", "unknown bot", ["a", "b"]), {
		taskId: "",
		state: "",
		error: "unknown bot",
		knownBots: ["a", "b"],
	});
	assert.deepEqual(buildRefusalResult("", "unknown bot", undefined), {
		taskId: "",
		state: "",
		error: "unknown bot",
	});
});
