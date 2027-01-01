// The Grids section's pure part, apart from React so a test can read it: the rail row a grid's Selection row becomes.
// A grid is a thing (`pasevin.kurowire.grid`) living in a workspace; the Selection lists grids at any depth below the
// root, so this builds each a `RailRow` the coding row view draws — its line, its icon (Kurowire's), its link opening
// the grid. The row stands on its own (it is not in the coding tree's places list), so none of the tree's hiding
// reaches it: that is the whole point of the section.

import type { SelectionRow, ThingId } from "@earendil-works/pi-roam/v1";
import type { RailRow } from "@earendil-works/pi-roam/v1/web/coding";

/**
 * The rail row a grid's Selection row becomes: a thing row of the grid's kind, living in its workspace (`parent`). It
 * is a grid living at its level (`from: null`, `letIn: true`), never one shown inside a session, so the coding row
 * view gives it Kurowire's grid look and a link that opens the grid. Its `path` names only its own workspace: the row
 * view reads `workspace` and `thing` to open and to match the selection, not the path, as a Selection's own rows do.
 */
export function gridRow(row: SelectionRow<ThingId>): RailRow {
	return {
		kind: "thing",
		workspace: row.parent,
		thing: row.row,
		thingKind: row.kind,
		name: row.name,
		from: null,
		letIn: true,
		shares: false,
		places: false,
		fixed: false,
		kept: false,
		hidden: false,
		path: [row.parent],
	};
}
