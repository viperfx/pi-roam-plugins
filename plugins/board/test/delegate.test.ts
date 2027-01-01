// The native-only delegate orchestrator: it mints a local id, inserts the task with its nonce, and wakes the bot with
// the task text + callback URL + nonce — and, by construction, makes NO external-board call (there is no HTTP/board
// seam to wire; the only side effects are the injected store insert and the fail-open wake).

import assert from "node:assert/strict";
import { it } from "node:test";
import type { BotListing } from "../contract.ts";
import { runDelegate } from "../src/delegate.ts";

const catalog: BotListing[] = [
	{
		slug: "last30days",
		name: "Last 30 days",
		purpose: "growth",
		taskHint: "frame it as a weekly review",
		wired: true,
	},
];

/** A recording fake of every seam `runDelegate` needs. There is deliberately NO network/board seam. */
function fakeDeps(over: Partial<Parameters<typeof runDelegate>[1]> = {}) {
	const inserts: unknown[] = [];
	const wakes: unknown[] = [];
	let counter = 0;
	const deps = {
		wakeBots: true,
		listBots: () => catalog,
		resolveChannel: async (_session: string) => "work/proj",
		nextTaskId: () => String(++counter),
		mintNonce: () => "NONCE",
		callbackUrlFor: (taskId: string) => `https://pi.test/x/viperfx.board/result/${taskId}`,
		insertTask: (args: unknown) => void inserts.push(args),
		wake: async (args: unknown) => {
			wakes.push(args);
			return true;
		},
		now: () => 1000,
		...over,
	};
	return { deps, inserts, wakes };
}

it("mints an id, inserts the task with its nonce, and wakes the bot natively (no board call)", async () => {
	const f = fakeDeps();
	const result = await runDelegate({ session: "sess-A", task: "research X", bot: "last30days" }, f.deps);

	assert.equal(result.taskId, "1");
	assert.equal(result.state, "pending");
	assert.equal(result.channel, "work/proj");
	assert.equal(result.bot, "last30days");
	assert.equal(result.tracked, true);
	assert.equal(result.woke, true);
	assert.equal(result.taskHint, "frame it as a weekly review");

	assert.equal(f.inserts.length, 1);
	assert.deepEqual(f.inserts[0], {
		taskId: "1",
		session: "sess-A",
		bot: "last30days",
		text: "research X",
		channel: "work/proj",
		nonce: "NONCE",
		nowMs: 1000,
	});
	// The wake carries the task text + the single-use callback URL + nonce — the whole task, no board to pull from.
	assert.equal(f.wakes.length, 1);
	assert.deepEqual(f.wakes[0], {
		bot: "last30days",
		taskId: "1",
		task: "research X",
		callbackUrl: "https://pi.test/x/viperfx.board/result/1",
		nonce: "NONCE",
	});
});

it("refuses an unknown bot WITHOUT creating a task or waking anything", async () => {
	const f = fakeDeps();
	const result = await runDelegate({ session: "sess-A", task: "do it", bot: "ghost" }, f.deps);
	assert.equal(result.tracked, false);
	assert.equal(result.woke, false);
	assert.ok(result.error?.includes("unknown bot"));
	assert.deepEqual(result.knownBots, ["last30days"]);
	assert.equal(f.inserts.length, 0);
	assert.equal(f.wakes.length, 0);
});

it("still inserts but does not wake when waking is off, or when no bot is named", async () => {
	const off = fakeDeps({ wakeBots: false });
	const r1 = await runDelegate({ session: "s", task: "t", bot: "last30days" }, off.deps);
	assert.equal(r1.tracked, true);
	assert.equal(r1.woke, false);
	assert.equal(off.inserts.length, 1);
	assert.equal(off.wakes.length, 0);

	const noBot = fakeDeps();
	const r2 = await runDelegate({ session: "s", task: "t" }, noBot.deps);
	assert.equal(r2.tracked, true);
	assert.equal(r2.bot, null);
	assert.equal(r2.woke, false);
	assert.equal(noBot.inserts.length, 1);
	assert.equal(noBot.wakes.length, 0);
});
