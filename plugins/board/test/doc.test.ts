// The durable-artifact pure parts: the create gate (`shouldCreateResultDoc`), the title, and the document body builder.

import assert from "node:assert/strict";
import { it } from "node:test";
import { buildResultDoc, type DocTask, docTitle, shouldCreateResultDoc } from "../src/doc.ts";

const task = (over: Partial<DocTask> = {}): DocTask => ({
	taskId: "42",
	session: "sess-A",
	bot: "grok",
	text: "research the competitive landscape for X",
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

it("builds a title with the bot, a folded short task, and the UTC day", () => {
	const title = docTitle({ bot: "grok", task: "line one\nline two", completedAtIso: "2026-12-31T09:15:00.000Z" });
	assert.equal(title, "Board \u00b7 grok \u00b7 line one line two \u00b7 2026-12-31");
});

it("falls back to 'task' when there is no bot and truncates a very long task", () => {
	const title = docTitle({ bot: null, task: "x".repeat(300), completedAtIso: "2026-01-02T00:00:00.000Z" });
	assert.match(title, /^Board \u00b7 task \u00b7 x+\u2026 \u00b7 2026-01-02$/);
	assert.ok(title.length <= 200);
});

it("builds a document with frontmatter, metadata, the task text, and the result", () => {
	const { title, markdown } = buildResultDoc({
		task: task(),
		resultText: "the full research result",
		project: "Acme",
		channel: "work/acme",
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
	assert.match(markdown, /- \*\*Channel:\*\* work\/acme/);
	assert.match(markdown, /## Task\n\nresearch the competitive landscape for X/);
	assert.match(markdown, /## Result\n\nthe full research result/);
	// No external board link any more.
	assert.ok(!markdown.includes("**Board:**"));
});

it("handles no project and a failure-free metadata block", () => {
	const { markdown } = buildResultDoc({
		task: task(),
		resultText: "done",
		project: null,
		channel: "work",
		completedAtIso: "2026-12-31T00:00:00.000Z",
	});
	assert.match(markdown, /project: ""/);
	assert.match(markdown, /- \*\*Project:\*\* \u2014/);
});
