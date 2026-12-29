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

/** Whether a rail row is a coding-project workspace (the places listed in the Repositories section). */
export function isCodingProjectRow(row: RailRow): boolean {
	return row.kind === "workspace" && row.workspaceKind === CODING_PROJECT_KIND;
}

/**
 * The CSS that hides the given rail-row ids from the tree below (`[data-coding-places]`), each by the id the tree marks
 * its row with (`data-coding-item`); empty where there is nothing to hide, so the caller adopts no empty sheet.
 */
export function hideCss(ids: readonly string[]): string {
	const selector = ids.map((id) => `[data-coding-places] [data-coding-item="${CSS.escape(id)}"]`).join(",");
	return selector === "" ? "" : `${selector}{display:none}`;
}
