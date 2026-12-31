// The durable-artifact pure parts: the create gate (`shouldCreateResultDoc`), the content-length measure, the title,
// the board link, and the document body builder.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { BoardTaskDetail } from "../src/client.ts";
import type { TrackedTask } from "../src/deliver.ts";
import { boardTaskLink, buildResultDoc, docTitle, resultContentLength, shouldCreateResultDoc } from "../src/doc.ts";

const task = (over: Partial<TrackedTask> = {}): TrackedTask => ({
	taskId: "42",
	session: "sess-A",
	bot: "grok",
	text: "research the competitive landscape for X",
	...over,
});

const detail = (over: Partial<BoardTaskDetail> = {}): BoardTaskDetail => ({
	id: "42",
	channel: "work/acme",
	text: "research the competitive landscape for X",
	thread: "t",
	labels: {},
	createdAt: "d",
	state: "completed",
	result: "A".repeat(300),
	reason: null,
	epoch: 1,
	creator: "local:user:viperfx+pi/sess-A",
	claimUntil: null,
	replies: [],
	...over,
});

it("creates a doc only when enabled, completed, past the threshold, and none exists yet", () => {
	const base = { enabled: true, minResultChars: 200, hasDoc: false, state: "completed", resultLength: 300 };
	assert.ok(shouldCreateResultDoc(base));
	assert.ok(!shouldCreateResultDoc({ ...base, enabled: false }));
	assert.ok(!shouldCreateResultDoc({ ...base, hasDoc: true }));
	assert.ok(!shouldCreateResultDoc({ ...base, state: "failed" }));
	assert.ok(!shouldCreateResultDoc({ ...base, state: "canceled" }));
	assert.ok(!shouldCreateResultDoc({ ...base, resultLength: 199 }));
	assert.ok(shouldCreateResultDoc({ ...base, resultLength: 200 }));
});

it("measures the result plus its replies for the threshold", () => {
	assert.equal(resultContentLength(detail({ result: "abc", replies: [] })), 3);
	assert.equal(
		resultContentLength(
			detail({
				result: null,
				replies: [
					{ id: "1", text: "hello", author: "grok", createdAt: "d" },
					{ id: "2", text: "world!", author: "grok", createdAt: "d" },
				],
			}),
		),
		11,
	);
});

it("builds a title with the bot, a folded short task, and the UTC day", () => {
	const title = docTitle({ bot: "grok", task: "line one\nline two", completedAtIso: "2026-12-31T09:15:00.000Z" });
	assert.equal(title, "Board \u00b7 grok \u00b7 line one line two \u00b7 2026-12-31");
});

it("falls back to 'task' when there is no bot and truncates a very long task", () => {
	const title = docTitle({ bot: null, task: "x".repeat(300), completedAtIso: "2026-01-02T00:00:00.000Z" });
	assert.match(title, /^Board \u00b7 task \u00b7 x+\u2026 \u00b7 2026-01-02$/);
	assert.ok(title.length <= 200);
});

it("builds a board link with the channel and task id", () => {
	assert.equal(
		boardTaskLink("https://forge.tail87a29.ts.net:4325/", "work/acme", "42"),
		"https://forge.tail87a29.ts.net:4325/ (task #42, channel work/acme)",
	);
});

it("builds a document with frontmatter, metadata, the task text, the result, and replies", () => {
	const { title, markdown } = buildResultDoc({
		task: task(),
		detail: detail({
			result: "the full research result",
			replies: [{ id: "9", text: "a follow-up note", author: "grok", createdAt: "d" }],
		}),
		project: "Acme",
		channel: "work/acme",
		boardWebUrl: "https://forge.tail87a29.ts.net:4325",
		completedAtIso: "2026-12-31T09:15:00.000Z",
	});
	assert.match(title, /^Board \u00b7 grok \u00b7 research the competitive landscape for X \u00b7 2026-12-31$/);
	// Frontmatter.
	assert.match(markdown, /^---\ntype: BoardResult\n/);
	assert.match(markdown, /task: "42"/);
	assert.match(markdown, /bot: "grok"/);
	assert.match(markdown, /channel: "work\/acme"/);
	assert.match(markdown, /project: "Acme"/);
	assert.match(markdown, /session: "sess-A"/);
	assert.match(markdown, /completedAt: "2026-12-31T09:15:00.000Z"/);
	// Body.
	assert.match(markdown, /# Board \u00b7 grok \u00b7 research the competitive landscape for X \u00b7 2026-12-31/);
	assert.match(markdown, /- \*\*Task id:\*\* 42/);
	assert.match(
		markdown,
		/- \*\*Board:\*\* https:\/\/forge\.tail87a29\.ts\.net:4325\/ \(task #42, channel work\/acme\)/,
	);
	assert.match(markdown, /## Task\n\nresearch the competitive landscape for X/);
	assert.match(markdown, /## Result\n\nthe full research result/);
	assert.match(markdown, /## Replies\n\n\*\*grok:\*\*\n\na follow-up note/);
});

it("notes when the result arrived only in the replies", () => {
	const { markdown } = buildResultDoc({
		task: task(),
		detail: detail({
			result: null,
			replies: [{ id: "9", text: "answer in thread", author: "grok", createdAt: "d" }],
		}),
		project: null,
		channel: "work",
		boardWebUrl: "https://board.test",
		completedAtIso: "2026-12-31T00:00:00.000Z",
	});
	assert.match(markdown, /## Result\n\n_\(the result arrived in the thread replies below\)_/);
	assert.match(markdown, /project: ""/);
	assert.match(markdown, /- \*\*Project:\*\* \u2014/);
});
