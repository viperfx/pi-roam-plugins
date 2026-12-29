// The pure parts: which rail rows count as coding projects, and the CSS that hides a set of ids from the tree below.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { RailRow } from "@earendil-works/pi-roam/v1/web/coding";
import { CODING_PROJECT_KIND, hideCss, isCodingProjectRow } from "../src/repos.ts";

// `hideCss` uses the browser's `CSS.escape`; node has no `CSS` global, so a minimal shim stands in for the test.
if (typeof (globalThis as { CSS?: unknown }).CSS === "undefined") {
	(globalThis as { CSS?: { escape(value: string): string } }).CSS = {
		escape: (value: string) => value.replace(/["\\]/g, (c) => `\\${c}`),
	};
}

/** A coding-project place row with the given id. */
function projectRow(workspace: string): RailRow {
	return {
		kind: "workspace",
		workspace,
		workspaceKind: CODING_PROJECT_KIND,
		name: workspace,
		path: [],
		presence: { kind: "present", touchedAt: 0, attention: undefined, summary: undefined, marks: {} },
		access: undefined,
	} as unknown as RailRow;
}

it("counts a coding-project workspace row, not a session or another kind", () => {
	assert.equal(isCodingProjectRow(projectRow("w1")), true);
	const session = { ...projectRow("w2"), workspaceKind: "pi.sessions.session" } as RailRow;
	assert.equal(isCodingProjectRow(session), false);
	const thing = { kind: "thing" } as unknown as RailRow;
	assert.equal(isCodingProjectRow(thing), false);
});

it("hides each id under the tree, and nothing for an empty set", () => {
	assert.equal(hideCss([]), "");
	assert.equal(hideCss(["w1"]), '[data-coding-places] [data-coding-item="w1"]{display:none}');
	const css = hideCss(["w1", "w2"]);
	assert.match(css, /\[data-coding-item="w1"\]/);
	assert.match(css, /\[data-coding-item="w2"\]/);
	assert.ok(css.endsWith("{display:none}"));
});
