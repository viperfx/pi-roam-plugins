// The plugin's pure parts, apart from React so a test can read them: which rail rows are coding projects, and the CSS
// that hides a set of ids from the tree below.

import type { KindName } from "@earendil-works/pi-roam/v1";
import type { RailRow } from "@earendil-works/pi-roam/v1/web/coding";

/**
 * The coding-project workspace kind (`pi.coding.project`). The coding plugin doesn't export its kind token to plugins,
 * so it is named by its string; `RailRow.workspaceKind` is a `KindName` (a branded string), so the literal is cast to
 * compare.
 */
export const CODING_PROJECT_KIND = "pi.coding.project" as KindName;

/**
 * The session workspace kind (`pi.sessions.session`), the same string `SessionWorkspace.name` carries; named here so
 * the pure parts can tell a session row from a place row without importing the sessions runtime.
 */
export const SESSION_KIND = "pi.sessions.session" as KindName;

/** Whether a rail row is a coding-project workspace (the places listed in the Repositories section). */
export function isCodingProjectRow(row: RailRow): boolean {
	return row.kind === "workspace" && row.workspaceKind === CODING_PROJECT_KIND;
}

/**
 * Whether a child rail row is a place that opens to show its own children (a non-session workspace): its fold shows
 * the sessions and sub-places below it. A session row is a leaf here (its own things fold is the coding tree's); a
 * thing row never folds in this section.
 */
export function isExpandablePlaceRow(row: RailRow): boolean {
	return row.kind === "workspace" && row.workspaceKind !== SESSION_KIND;
}

/** A rail row's stable key: its workspace's id, or a thing's id. */
export function rowKey(row: RailRow): string {
	return row.kind === "workspace" ? row.workspace : row.thing;
}

/**
 * The child rows an open project (or sub-place) fold shows, in the rail's own order: its sessions first (newest first,
 * as the level gives them), then its sub-places by name. Mirrors the coding tree's level, which lists sessions before
 * places.
 */
export function childRows(level: {
	readonly sessions: readonly RailRow[];
	readonly places: readonly RailRow[];
}): readonly RailRow[] {
	return [...level.sessions, ...level.places];
}

/**
 * The CSS that hides the given rail-row ids from the tree below (`[data-coding-places]`), each by the id the tree marks
 * its row with (`data-coding-item`); empty where there is nothing to hide, so the caller adopts no empty sheet.
 */
export function hideCss(ids: readonly string[]): string {
	const selector = ids.map((id) => `[data-coding-places] [data-coding-item="${CSS.escape(id)}"]`).join(",");
	return selector === "" ? "" : `${selector}{display:none}`;
}
