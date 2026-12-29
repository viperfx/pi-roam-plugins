import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ScheduledAttempts } from "../attempts.server.ts";
import { type ClaimedDueTask, SchedulerStore } from "../store.ts";

it("runs only four scheduled attempts and reuses a slot after failure", async (test) => {
	const store = new SchedulerStore(":memory:");
	test.after(() => store.close());
	const start = Date.parse("2026-12-27T00:00:00Z");
	const jobs = Array.from({ length: 5 }, (_, i) =>
		store.createTask(
			{
				name: `Test ${i}`,
				session: "session" as SessionId,
				conversation: "1" as ConversationKey,
				kind: "cron",
				cron: "* * * * *",
				timezone: "UTC",
				prompt: "Check",
				enabled: true,
			},
			start,
		),
	);
	const runner = new ScheduledAttempts();
	const gates = jobs.map(() => Promise.withResolvers<void>());
	const started: string[] = [];
	const errors: string[] = [];
	const run = ({ task }: ClaimedDueTask) => {
		started.push(task.id);
		return gates[jobs.findIndex((job) => job.id === task.id)]!.promise;
	};
	const tick = (now: number) => runner.dispatch(store, now, run, (id) => errors.push(id));
	try {
		assert.equal(tick(start + 60_000).claimed.length, 4);
		await Promise.resolve();
		assert.equal(started.length, 4);
		const waiting = jobs.find((job) => !started.includes(job.id))!.id;
		assert.ok(tick(start + 120_000).claimed.length === 0);
		const done = started[0]!;
		gates[jobs.findIndex((job) => job.id === done)]!.reject(new Error("expected"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(errors, [done]);
		assert.equal(tick(start + 120_000).claimed[0]?.task.id, waiting);
		const next = tick(start + 180_000);
		assert.equal(next.claimed.length, 0);
	} finally {
		for (const gate of gates) gate.resolve();
		await runner.settle();
	}
});
