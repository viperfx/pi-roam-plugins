import assert from "node:assert/strict";
import { test } from "node:test";
import { PluginError } from "@earendil-works/pi-roam/v1";
import { authorizedSnapshot } from "../broker.snapshot.worker.ts";

const bound = (revision: string, value = revision) => ({ kind: "bound" as const, revision, definition: { value } });
const stale = () => new PluginError("pi.providers.stale" as never, "synthetic stale");
test("retries a stale bound authorization against the newer revision exactly once", async () => {
	let reads = 0;
	const asked: string[] = [];
	const result = await authorizedSnapshot({
		read: async () => (++reads < 3 ? bound("one") : bound("two")),
		authorize: async (value) => {
			assert.equal(value.kind, "bound");
			asked.push(value.revision);
			if (value.revision === "one") throw stale();
			return `credential-${value.revision}`;
		},
		check: () => {},
		wait: async () => {},
	});
	assert.deepEqual(asked, ["one", "two"]);
	assert.deepEqual(result, { definition: bound("two"), auth: "credential-two" });
});
test("restarts auth when revision changes after authorization, but fails on a second change", async () => {
	let reads = 0;
	const asked: string[] = [];
	await assert.rejects(
		authorizedSnapshot({
			read: async () => bound(String(++reads)),
			authorize: async (value) => {
				if (value.kind !== "bound") throw new Error();
				asked.push(value.revision);
				return value.revision;
			},
			check: () => {},
		}),
		/definition changed/,
	);
	assert.deepEqual(asked, ["1", "2"]);
});
test("fails closed for changed plain data, same revision changes and non-stale errors", async () => {
	for (const values of [
		[
			{ kind: "plain" as const, definition: { value: 1 } },
			{ kind: "plain" as const, definition: { value: 2 } },
		],
		[bound("one", "a"), bound("one", "b")],
	]) {
		let reads = 0,
			calls = 0;
		await assert.rejects(
			authorizedSnapshot({
				read: async () => values[Math.min(reads++, 1)]!,
				authorize: async () => {
					calls++;
					return "auth";
				},
				check: () => {},
			}),
		);
		assert.equal(calls, 1);
	}
	let calls = 0;
	await assert.rejects(
		authorizedSnapshot({
			read: async () => bound("one"),
			authorize: async () => {
				calls++;
				throw new Error("unavailable");
			},
			check: () => {},
		}),
		/unavailable/,
	);
	assert.equal(calls, 1);
});
test("stale without a new revision never dispatches, and rechecks access", async () => {
	let checks = 0;
	await assert.rejects(
		authorizedSnapshot({
			read: async () => bound("one"),
			authorize: async () => {
				throw stale();
			},
			check: () => {
				if (++checks === 3) throw new Error("revoked");
			},
			wait: async () => {},
		}),
		/revoked/,
	);
});
