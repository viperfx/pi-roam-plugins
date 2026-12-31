// One pull request, however its address is written: kept once, with one set of limits.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { Watched } from "../contract.ts";
import { outputsOnce, pullAddress, pullAddresses, watchedOnce } from "../src/pull-requests/address.ts";
import { followed } from "../src/pull-requests/news.ts";
import { pullsIn } from "../src/pull-requests/pulls-in.ts";

const url = "https://github.com/maya/films/pull/9";
const WAYS = [url, "https://github.com/Maya/Films/pull/9", "https://github.com/maya/FILMS/pull/9"];
const NOT = ["/pull/09", "/pull/0", "/pull/9/files", "/pull/"].map((end) => `https://github.com/maya/films${end}`);
const told = (over: Partial<Watched>): Watched => ({
	conversation: "2" as ConversationKey,
	failed: "",
	conflict: "",
	said: "",
	wakes: 0,
	...over,
});

it("reads every way to write an address as one, and nothing else as one", () => {
	assert.deepEqual(pullAddresses([...WAYS, ...NOT]), [url]);
	assert.equal(pullAddress(`https://github.com/maya/films/pull/${"9".repeat(400)}`), undefined);
});

it("follows it once, also where an earlier version kept it more than once", () => {
	const stored = {
		[WAYS[1]!]: told({ failed: "aaa", said: "2026-01-02", wakes: 2 }),
		[NOT[0]!]: told({ wakes: 1 }),
		[url]: told({ conversation: "3" as ConversationKey, conflict: "bbb", said: "2026-01-03", wakes: 5 }),
	};
	const once = { [url]: told({ failed: "aaa", conflict: "bbb", said: "2026-01-03", wakes: 5 }) };
	assert.deepEqual(watchedOnce(stored), once);
	assert.deepEqual(followed(stored, [...WAYS, ...NOT], "4" as ConversationKey), once);
	assert.deepEqual(outputsOnce({ 2: { files: [], pulls: [...WAYS, ...NOT] } })[2]?.pulls, [url]);
});

it("keeps the pull request a command opened among very many others, and leaves out what is too long", () => {
	const other = (number: number) => `https://github.com/maya/clips/pull/${number}`;
	const others = Array.from({ length: 200 }, (_, index) => other(index + 1));
	const long = `https://github.com/maya/films/pull/${"1".repeat(300)}`;
	const opened = (lines: readonly string[]) =>
		pullsIn("bash", { command: "gh pr create --fill" }, { output: lines.join("\n") });
	for (const lines of [
		[url, long, ...others],
		[...others, long, url],
	]) {
		assert.ok(opened(lines).includes(url));
		assert.equal(opened(lines).length, 60);
	}
	assert.deepEqual(opened([long, url]), [url]);
});
