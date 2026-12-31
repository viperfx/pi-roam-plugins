// The plugin's web contract (`@earendil-works/pi-roam/v1/web/board`): the Board side-pane's token. The pane is a side
// entry of `SessionParts` (the same mechanism as the built-in Terminals / Files / Changes panes), so it is inherently
// session-scoped: its component receives the `session` prop and resolves it to the project whose board it shows.

import { bool } from "@earendil-works/pi-roam/v1";
import { plugin } from "@earendil-works/pi-roam/v1/web";

/** The plugin's names on the page: the Board side entry's token (no piece of its own, so a token of `undefined`). */
const boardWeb = plugin("viperfx.board");

/** The Board pane, a side entry of `SessionParts`: this session's project's live board (reactively pushed). */
export const BoardPane = boardWeb.sidePart<undefined>("pane");

/**
 * Whether the coding-rail Board fold stands open, kept per person on this device, keyed by the rail root — the same
 * stored-page-slot pattern `viperfx.repos` uses for its Repositories section. Open until the person folds it.
 */
export const RailFoldOpen = boardWeb.pageSlot<boolean>("rail-fold-open", {
	initial: true,
	stored: { version: 1, schema: bool() },
});
