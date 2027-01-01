// The plugin's server-registered names the page reads by name: the Selection that finds every Kurowire grid below the
// rail root. A module of its own (imports only `/v1` and the plugin's maker), so the server facet and the page both
// take it without pulling in React.

import type { KindName } from "@earendil-works/pi-roam/v1";
import { reposPlugin } from "./plugin.ts";

/**
 * The Kurowire grid thing kind (`pasevin.kurowire.grid`). Kurowire doesn't export its kind token to other plugins, so
 * the kind is named by its string; the Selection's token carries `kind: "thing"` so its rows key by `ThingId`.
 */
export const GRID_KIND = "pasevin.kurowire.grid" as KindName;

/** The grid kind as a Selection token: its `name` is all the spec reads; `kind: "thing"` keys the rows by `ThingId`. */
const GRID_TOKEN = { kind: "thing", name: GRID_KIND } as const;

/**
 * Every Kurowire grid anywhere below the rail root, newest activity first. Grids live nested under projects, not right
 * below the root, so the Grids section can't read them level by level; a `below` Selection gathers them at any depth,
 * the same way benv.projects lists a project's sessions. With Kurowire not installed the kind has no things and the
 * list is empty.
 */
export const GridsBelow = reposPlugin.selection("grids", {
	kinds: [GRID_TOKEN],
	depth: "below",
	sort: [{ by: "touchedAt", dir: "desc" }],
});
