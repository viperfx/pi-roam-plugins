import assert from "node:assert/strict";
import { it } from "node:test";
import { gatherQuestions, type InboxPage, MAX_PAGES, reminderKey, waitingIn } from "../question-reminder.ts";

const Q = "pi.things.question";
const row = (request: string, type = Q, conversation?: { session: string; key: string; entry?: string }) => ({
	request,
	type,
	conversation,
	outcome: null,
	canAnswer: true,
	available: true,
});
const here = { session: "s1", key: "1" };

it("keeps only Question rows that name their chat, newest first, and ignores everything else", async () => {
	const pages: InboxPage[] = [
		{
			rows: [
				row("a", Q, { ...here, entry: "7" }),
				row("approval", "pi.things.role", here),
				row("no-origin", Q),
				row("odd-key", Q, { session: "s1", key: "01", entry: "1" }),
				row("odd-entry", Q, { ...here, entry: "01" }),
				row("other-chat", Q, { session: "s1", key: "2", entry: "2" }),
				{ ...row("settled", Q, here), outcome: { kind: "resolved" } },
				row("a", Q, here),
				{ ...row("not-mine", Q, here), canAnswer: false },
				{ ...row("withdrawn-form", Q, here), available: false },
			],
			next: "a",
		},
		{ rows: [row("b", Q, { ...here, entry: "3" })] },
	];
	const calls: (string | undefined)[] = [];
	const snapshot = await gatherQuestions(
		async (after) => {
			calls.push(after);
			return pages[calls.length - 1]!;
		},
		Q,
		() => true,
	);
	assert.deepEqual(calls, [undefined, "a"]);
	assert.equal(snapshot?.complete, true);
	assert.deepEqual(
		waitingIn(snapshot!, "s1", "1").rows.map(({ request }) => request),
		["a", "odd-entry", "b"],
	);
	assert.equal(waitingIn(snapshot!, "s1", "1").rows[1]?.entry, undefined, "a non-canonical entry id gets no link");
	assert.equal(waitingIn(snapshot!, "s1", "2").count, 1);
	assert.equal(waitingIn(snapshot!, "s2", "1").count, 0);
	assert.equal(snapshot?.by.has(reminderKey("s1", "1")), true);
});

it("stops at the page cap and says the count is incomplete, and publishes nothing once superseded", async () => {
	let n = 0;
	const endless = async () => ({ rows: [row(`r${n}`, Q, { ...here, entry: String(n) })], next: `r${++n}` });
	const capped = await gatherQuestions(endless, Q, () => true);
	assert.equal(n, MAX_PAGES);
	assert.equal(capped?.complete, false);
	assert.equal(waitingIn(capped!, "s1", "1").count, MAX_PAGES);
	assert.equal(waitingIn(capped!, "s1", "1").exact, false);
	let current = true;
	const superseded = await gatherQuestions(
		async () => {
			current = false;
			return { rows: [row("x", Q, here)] };
		},
		Q,
		() => current,
	);
	assert.equal(superseded, undefined);
});
