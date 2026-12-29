// The pure parts: which rail rows count as coding projects, and the CSS that hides a set of ids from the tree below.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { RailRow } from "@earendil-works/pi-roam/v1/web/coding";
import {
	CODING_PROJECT_KIND,
	childRows,
	hideCss,
	isCodingProjectRow,
	isExpandablePlaceRow,
	rowKey,
	SESSION_KIND,
} from "../src/repos.ts";

// `hideCss` uses the browser's `CSS.escape`; node has no `CSS` global, so a minimal shim stands in for the test.
if (typeof (globalThis as { CSS?: unknown }).CSS === "undefined") {
	(globalThis as { CSS?: { escape(value: string): string } }).CSS = {
		escape: (value: string) => value.replace(/["\\]/g, (c) => `\\${c}`),
	};
}

/** A workspace place row of the given kind and id. */
function placeRow(workspace: string, kind = CODING_PROJECT_KIND): RailRow {
	return {
		kind: "workspace",
		workspace,
		workspaceKind: kind,
		name: workspace,
		path: [],
		presence: { kind: "present", touchedAt: 0, attention: undefined, summary: undefined, marks: {} },
		access: undefined,
	} as unknown as RailRow;
}

/** A coding-project place row with the given id. */
function projectRow(workspace: string): RailRow {
	return placeRow(workspace);
}

/** A session row with the given id. */
function sessionRow(workspace: string): RailRow {
	return placeRow(workspace, SESSION_KIND);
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

it("treats a non-session workspace as an expandable place, a session as a leaf", () => {
	assert.equal(isExpandablePlaceRow(projectRow("w1")), true);
	assert.equal(isExpandablePlaceRow(placeRow("w2", "pi.test-places.place" as typeof CODING_PROJECT_KIND)), true);
	assert.equal(isExpandablePlaceRow(sessionRow("s1")), false);
	assert.equal(isExpandablePlaceRow({ kind: "thing" } as unknown as RailRow), false);
});

it("keys a workspace row by its workspace id", () => {
	assert.equal(rowKey(projectRow("w1")), "w1");
	assert.equal(rowKey({ kind: "thing", thing: "t1" } as unknown as RailRow), "t1");
});

it("lists a level's children sessions first, then its places, in the given order", () => {
	const s1 = sessionRow("s1");
	const s2 = sessionRow("s2");
	const p1 = projectRow("p1");
	const p2 = projectRow("p2");
	assert.deepEqual(childRows({ sessions: [s1, s2], places: [p1, p2] }), [s1, s2, p1, p2]);
	assert.deepEqual(childRows({ sessions: [], places: [] }), []);
});
