import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { TableItem } from "@earendil-works/pi-roam/v1";
import type { RegisteredServerJob } from "../contract.server.ts";
import { RegisteredJobRunner, RegisteredJobStore } from "../registered-jobs.server.ts";

const noon = Date.UTC(2026, 11, 29, 12);
const min = 60_000;

async function dbPath(test: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "scheduler-registered-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	return join(root, "scheduler.sqlite");
}

function registrations(run: RegisteredServerJob["run"]) {
	const job = { id: "fixture.nightly", title: "Fixture nightly", cron: "* * * * *", timezone: "UTC", run };
	const jobs = new Map<string, TableItem<RegisteredServerJob>>([
		[job.id, { plugin: "fixture.scheduler", value: job }],
	]);
	return { job, jobs };
}

it("retains future firings on restart, skips past due work, and resumes at the next future match", async (test) => {
	const path = await dbPath(test);
	const seen: number[] = [];
	const { job, jobs } = registrations(async (now) => {
		seen.push(now);
	});
	const begin = () => {
		const store = new RegisteredJobStore(path);
		return {
			store,
			runner: new RegisteredJobRunner(
				store,
				() => jobs,
				(_, error) => assert.fail(String(error)),
			),
		};
	};
	const initial = begin();
	initial.runner.tick(noon);
	assert.equal(initial.store.nextFire(job.id), noon + min);
	await initial.runner.stop();
	const before = begin();
	before.runner.tick(noon + 30_000);
	assert.equal(before.store.nextFire(job.id), noon + min);
	before.runner.tick(noon + min);
	await setImmediate();
	assert.deepEqual(seen, [noon + min]);
	await before.runner.stop();
	const after = begin();
	after.runner.tick(noon + 5 * min + 15_000);
	assert.equal(after.store.nextFire(job.id), noon + 6 * min);
	await setImmediate();
	assert.deepEqual(seen, [noon + min], "no downtime backlog is dispatched");
	after.runner.tick(noon + 6 * min);
	await setImmediate();
	assert.deepEqual(seen, [noon + min, noon + 6 * min]);
	await after.runner.stop();
});

it("does not run the old registration after changing cron, timezone, or contributor", async (test) => {
	const path = await dbPath(test);
	const seen: string[] = [];
	const { job, jobs } = registrations(async () => {
		seen.push("old");
	});
	const store = new RegisteredJobStore(path);
	const runner = new RegisteredJobRunner(
		store,
		() => jobs,
		(_, error) => assert.fail(String(error)),
	);
	runner.tick(noon);
	runner.tick(noon + min);
	// The old occurrence was claimed, but the registry changed before invocation.
	const replacement = {
		...job,
		cron: "0 * * * *",
		run: async () => {
			seen.push("new");
		},
	};
	jobs.set(job.id, { plugin: "fixture.scheduler", value: replacement });
	await setImmediate();
	assert.deepEqual(seen, []);
	runner.tick(noon + min);
	assert.equal(store.nextFire(job.id), noon + 60 * min);
	jobs.set(job.id, { plugin: "fixture.scheduler", value: { ...replacement, timezone: "Asia/Kathmandu" } });
	runner.tick(noon + 2 * min);
	assert.equal(store.nextFire(job.id), noon + 15 * min);
	jobs.set(job.id, { plugin: "fixture.replacement", value: { ...replacement, timezone: "Asia/Kathmandu" } });
	runner.tick(noon + 15 * min);
	assert.equal(store.nextFire(job.id), noon + 75 * min);
	await setImmediate();
	assert.deepEqual(seen, []);
	await runner.stop();
});

it("does not overlap a running job on reload and drains the old connection before releasing its lease", async (test) => {
	const path = await dbPath(test);
	const seen: number[] = [];
	const finish = Promise.withResolvers<void>();
	const { job, jobs } = registrations(async (now) => {
		seen.push(now);
		await finish.promise;
	});
	test.after(() => finish.resolve());
	const firstStore = new RegisteredJobStore(path);
	const first = new RegisteredJobRunner(
		firstStore,
		() => jobs,
		(_, error) => assert.fail(String(error)),
	);
	first.tick(noon);
	first.tick(noon + min + 5_000);
	await setImmediate();
	assert.deepEqual(seen, [noon + min + 5_000]);
	// A second tick of the old runner cannot overlap its active callback either.
	first.tick(noon + 2 * min);
	assert.equal(firstStore.nextFire(job.id), noon + 3 * min);
	const drained = first.stop();
	const secondStore = new RegisteredJobStore(path);
	const second = new RegisteredJobRunner(
		secondStore,
		() => jobs,
		(_, error) => assert.fail(String(error)),
	);
	try {
		second.tick(noon + 2 * min + 1);
		assert.equal(secondStore.nextFire(job.id), noon + 3 * min);
		second.tick(noon + 3 * min);
		await setImmediate();
		assert.deepEqual(seen, [noon + min + 5_000], "the new runner cannot overlap the old one");
		assert.equal(secondStore.nextFire(job.id), noon + 4 * min);
		finish.resolve();
		await drained;
		second.tick(noon + 4 * min);
		await setImmediate();
		assert.deepEqual(seen, [noon + min + 5_000, noon + 4 * min]);
	} finally {
		finish.resolve();
		await drained;
		await second.stop();
	}
});

it("fences an outstanding claim from a second store, and never replays an interrupted firing", async (test) => {
	const path = await dbPath(test);
	const job = {
		id: "fixture.claim",
		signature: "fixture:cron:UTC",
		nextAfter: (now: number) => noon + (Math.floor((now - noon) / min) + 1) * min,
	};
	const old = new RegisteredJobStore(path);
	old.advance(job, noon, true);
	const claim = old.advance(job, noon + min, false);
	assert.ok(claim);
	old.renew(job.id, claim, noon + min + 20_000);
	const next = new RegisteredJobStore(path);
	try {
		assert.equal(next.advance(job, noon + min + 30_000, true), undefined);
		assert.equal(
			next.advance(job, noon + 2 * min, false),
			undefined,
			"live lease consumes this due occurrence without overlap",
		);
		assert.equal(next.nextFire(job.id), noon + 3 * min);
	} finally {
		old.close();
		next.close();
	}
	const restarted = new RegisteredJobStore(path);
	try {
		assert.equal(restarted.advance(job, noon + 3 * min + 30_000, true), undefined);
		assert.equal(restarted.nextFire(job.id), noon + 4 * min);
		const newClaim = restarted.advance(job, noon + 4 * min, false);
		assert.ok(newClaim, "new occurrences can run after lease expiry");
		assert.equal(restarted.renew(job.id, claim, noon + 4 * min), false);
		restarted.release(job.id, claim);
		assert.equal(restarted.renew(job.id, newClaim, noon + 4 * min), true, "stale release leaves the new lease alone");
	} finally {
		restarted.close();
	}
});

it("reports failed invocations and runs the next recurrence without retrying the failed firing", async () => {
	const errors: unknown[] = [];
	const seen: number[] = [];
	const { job, jobs } = registrations(async (now) => {
		seen.push(now);
		if (seen.length === 1) throw new Error("fixture run failed");
	});
	const store = new RegisteredJobStore(":memory:");
	const runner = new RegisteredJobRunner(
		store,
		() => jobs,
		(id, error) => errors.push([id, String(error)]),
	);
	try {
		runner.tick(noon);
		runner.tick(noon + min);
		await setImmediate();
		runner.tick(noon + min + 1);
		await setImmediate();
		assert.deepEqual(seen, [noon + min]);
		assert.deepEqual(errors, [[job.id, "Error: fixture run failed"]]);
		runner.tick(noon + 2 * min);
		await setImmediate();
		assert.deepEqual(seen, [noon + min, noon + 2 * min]);
	} finally {
		await runner.stop();
	}
});

it("retains the active token past expiry when a replacement runner ticks before the delayed heartbeat", async (test) => {
	const path = await dbPath(test);
	const seen: number[] = [];
	const finish = Promise.withResolvers<void>();
	const { job, jobs } = registrations(async (now) => {
		seen.push(now);
		await finish.promise;
	});
	const first = new RegisteredJobRunner(
		new RegisteredJobStore(path),
		() => jobs,
		(_, error) => assert.fail(String(error)),
		() => noon,
	);
	const second = new RegisteredJobRunner(
		new RegisteredJobStore(path),
		() => jobs,
		(_, error) => assert.fail(String(error)),
		() => noon,
	);
	const read = new DatabaseSync(path);
	const savedLease = () =>
		read
			.prepare("SELECT lease_token AS token, lease_until_ms AS expiry FROM registered_job_schedules WHERE id = ?")
			.get(job.id);
	try {
		first.tick(noon);
		first.tick(noon + min);
		await setImmediate();
		const original = savedLease();
		assert.ok(original?.token);
		assert.equal(original.expiry, noon + 3 * min);
		second.tick(noon + 2 * min + 1); // Observe the existing future firing before the old lease expires.
		const drained = first.stop();
		second.tick(noon + 4 * min); // Time moved past expiry without giving the heartbeat a turn.
		await setImmediate();
		assert.deepEqual(seen, [noon + min]);
		assert.equal(savedLease()?.token, original.token);
		assert.equal(savedLease()?.expiry, noon + 6 * min, "the replacement preserves and extends the old lease");
		second.tick(noon + 5 * min);
		await setImmediate();
		assert.deepEqual(seen, [noon + min]);
		finish.resolve();
		await drained;
		assert.equal(savedLease()?.token, null);
		second.tick(noon + 6 * min);
		await setImmediate();
		assert.deepEqual(seen, [noon + min, noon + 6 * min]);
	} finally {
		finish.resolve();
		await first.stop();
		await second.stop();
		read.close();
	}
});
