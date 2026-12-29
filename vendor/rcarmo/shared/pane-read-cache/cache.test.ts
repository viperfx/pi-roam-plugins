import { expect, test } from "bun:test";
import { PaneReadCache } from "./cache.ts";

const options = { expiresAt: (now: number) => now + 60_000 };

test("same client and query share a read; one unmount does not cancel the other", async () => {
	const cache = new PaneReadCache<number>(2);
	const client = {};
	const done = Promise.withResolvers<number>();
	let calls = 0;
	let signal: AbortSignal | undefined;
	const load = (current: AbortSignal) => {
		calls++;
		signal = current;
		return done.promise;
	};
	const one = cache.read(client, "first", load, options);
	const two = cache.read(client, "first", load, { ...options, force: true });
	one.release();
	await Promise.resolve();
	expect(calls).toBe(1);
	expect(signal?.aborted).toBe(false);
	done.resolve(42);
	expect(await two.promise).toBe(42);
	two.release();
	const warm = cache.read(client, "first", load, options);
	expect(warm.cached?.value).toBe(42);
	warm.release();
	expect(calls).toBe(1);
});

test("different queries and authorities stay separate; the last consumer aborts", async () => {
	const cache = new PaneReadCache<number>(1);
	const first = {};
	const second = {};
	const never = Promise.withResolvers<number>();
	let signal: AbortSignal | undefined;
	const pending = cache.read(
		first,
		"model:1",
		(value) => {
			signal = value;
			return never.promise;
		},
		options,
	);
	await Promise.resolve();
	expect(await cache.read(second, "model:1", async () => 11, options).promise).toBe(11);
	expect(await cache.read(first, "model:2", async () => 22, options).promise).toBe(22);
	const stopped = expect(pending.promise).rejects.toMatchObject({ name: "AbortError" });
	pending.release();
	await Promise.resolve();
	expect(signal?.aborted).toBe(true);
	never.resolve(333);
	await stopped;
	expect(cache.read(first, "model:1", async () => 1, options).cached).toBeUndefined();
	await cache.read(first, "model:3", async () => 3, options).promise;
	expect(cache.read(first, "model:2", async () => 4, options).cached).toBeUndefined();
	cache.forget(second);
	expect(cache.read(second, "model:1", async () => 2, options).cached).toBeUndefined();
});
