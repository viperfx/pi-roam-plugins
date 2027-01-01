// The Grids section's pure part: the rail row a grid's Selection row becomes.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { SelectionRow, ThingId } from "@earendil-works/pi-roam/v1";
import { GRID_KIND } from "../contract.ts";
import { gridRow } from "../src/grids.ts";

/** A grid's Selection row, living in workspace `parent`. */
function selectionRow(thing: string, parent: string, name = thing): SelectionRow<ThingId> {
	return {
		row: thing,
		kind: GRID_KIND,
		name,
		parent,
		touchedAt: 0,
		attention: "none",
		summary: null,
		marks: {},
		g: "",
		m1: false,
		n1: 0,
		s1: "",
		m2: false,
		n2: 0,
		s2: "",
		t: "",
	} as unknown as SelectionRow<ThingId>;
}

it("turns a grid's Selection row into a thing rail row that opens the grid", () => {
	const row = gridRow(selectionRow("g1", "w1", "Alpha"));
	assert.equal(row.kind, "thing");
	if (row.kind !== "thing") return;
	assert.equal(row.thing, "g1");
	assert.equal(row.workspace, "w1");
	assert.equal(row.thingKind, GRID_KIND);
	assert.equal(row.name, "Alpha");
	// A grid living at its level, never shown inside a session: the row view gives it the grid look and link.
	assert.equal(row.from, null);
	assert.equal(row.letIn, true);
	assert.equal(row.inSession, undefined);
	assert.equal(row.hidden, false);
	// Its path names its own workspace; the row view opens by workspace + thing, not the path.
	assert.deepEqual(row.path, ["w1"]);
});

it("names the Kurowire grid thing kind", () => {
	assert.equal(GRID_KIND, "pasevin.kurowire.grid");
});
