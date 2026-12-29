import assert from "node:assert/strict";
import { it } from "node:test";
import { diffParts } from "../diff.ts";

it("finds the old and new paths at each file and keeps patch-shaped source lines inside the hunk", () => {
	const raw = [
		'diff --git "a/old name.ts" "b/new name.py"',
		'--- "a/old name.ts"',
		'+++ "b/new name.py"',
		"@@ -3,2 +3,2 @@ section",
		"--- looks like an old file header",
		"+++ looks like a new file header",
		" continued",
		"@@ -20 +20,0 @@",
		"-removed",
		"\\ No newline at end of file",
		"--- /dev/null",
		"+++ b/other.go\t2026-01-01",
		"@@ -0,0 +1 @@",
		"+new file",
	].join("\r\n");
	const parts = diffParts(raw);
	assert.deepEqual(
		parts.map(({ oldPath, newPath, lines }) => [oldPath, newPath, lines.map(({ kind }) => kind)]),
		[
			[undefined, undefined, ["header", "header", "header"]],
			["a/old name.ts", "b/new name.py", ["hunk", "remove", "add", "context"]],
			["a/old name.ts", "b/new name.py", ["hunk", "remove", "note"]],
			[undefined, undefined, ["header", "header"]],
			[undefined, "b/other.go", ["hunk", "add"]],
		],
	);
	assert.equal(
		parts
			.flatMap(({ lines }) => lines)
			.map(({ text, newline }) => text + (newline ? "\n" : ""))
			.join(""),
		raw,
	);
});

it("keeps metadata and unrecognised hunk formats as plain patch text", () => {
	const raw = "diff --cc a.ts\n@@@ -1 -1 +1 @@@\n++ combined\n";
	const parts = diffParts(raw);
	assert.deepEqual(
		parts.flatMap(({ lines }) => lines.map(({ kind }) => kind)),
		["header", "header", "header"],
	);
	assert.equal(
		parts
			.flatMap(({ lines }) => lines)
			.map(({ text, newline }) => text + (newline ? "\n" : ""))
			.join(""),
		raw,
	);
});
