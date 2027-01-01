// The native-only reply orchestrator: a follow-up re-opens a task THIS session delegated and re-wakes its bot with
// the follow-up text as a fresh native task (a fresh single-use nonce). It refuses a task this session did not
// delegate, and makes no external-board call.

import assert from "node:assert/strict";
import { it } from "node:test";
import { runReply } from "../src/reply.ts";
import type { TrackedTask } from "../store.ts";

function fakeDeps(tracked: TrackedTask | undefined, over: Partial<Parameters<typeof runReply>[1]> = {}) {
	const reopened: string[] = [];
	const nonces: { taskId: string; nonce: string }[] = [];
	const wakes: unknown[] = [];
	const deps = {
		wakeBots: true,
		trackedTaskById: (_id: string) => tracked,
		reopenTask: (id: string) => {
			reopened.push(id);
			return true;
		},
		mintNonce: () => "FRESH",
		setNativeNonce: (taskId: string, nonce: string) => void nonces.push({ taskId, nonce }),
		callbackUrlFor: (id: string) => `https://pi.test/x/viperfx.board/result/${id}`,
		wake: async (args: unknown) => {
			wakes.push(args);
			return true;
		},
		...over,
	};
	return { deps, reopened, nonces, wakes };
}

const task = (over: Partial<TrackedTask> = {}): TrackedTask => ({
	taskId: "42",
	session: "sess-A",
	bot: "last30days",
	text: "original",
	...over,
});

it("re-opens the task and re-wakes the bot with the follow-up as a fresh native task", async () => {
	const f = fakeDeps(task());
	const out = await runReply({ session: "sess-A", taskId: "42", text: "please revise" }, f.deps);
	assert.deepEqual(out, { kind: "done", posted: true, woke: true });
	assert.deepEqual(f.reopened, ["42"]);
	assert.deepEqual(f.nonces, [{ taskId: "42", nonce: "FRESH" }]);
	assert.deepEqual(f.wakes[0], {
		bot: "last30days",
		taskId: "42",
		task: "please revise",
		callbackUrl: "https://pi.test/x/viperfx.board/result/42",
		nonce: "FRESH",
	});
});

it("refuses a task this session did not delegate (no re-open, no wake)", async () => {
	const other = fakeDeps(task({ session: "sess-B" }));
	assert.deepEqual(await runReply({ session: "sess-A", taskId: "42", text: "x" }, other.deps), {
		kind: "not-owned",
	});
	assert.equal(other.reopened.length, 0);
	assert.equal(other.wakes.length, 0);

	const missing = fakeDeps(undefined);
	assert.deepEqual(await runReply({ session: "sess-A", taskId: "99", text: "x" }, missing.deps), {
		kind: "not-owned",
	});
});

it("re-opens but does not wake when waking is off or there is no bot", async () => {
	const off = fakeDeps(task(), { wakeBots: false });
	const r1 = await runReply({ session: "sess-A", taskId: "42", text: "x" }, off.deps);
	assert.deepEqual(r1, { kind: "done", posted: true, woke: false });
	assert.deepEqual(off.reopened, ["42"]);
	assert.equal(off.wakes.length, 0);

	const noBot = fakeDeps(task({ bot: null }));
	const r2 = await runReply({ session: "sess-A", taskId: "42", text: "x" }, noBot.deps);
	assert.deepEqual(r2, { kind: "done", posted: true, woke: false });
	assert.equal(noBot.wakes.length, 0);
});
