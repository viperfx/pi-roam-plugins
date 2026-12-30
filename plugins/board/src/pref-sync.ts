// The owner preference -> store sync the server runs for `viperfx.board`. `server.ts` subscribes to the owner's
// `BoardPreference` and funnels each value through this helper while a person principal holds `BoardService` (the web
// Preferences pane holds it, so the sync is live while the owner edits). The principal-less deliver-back loop then
// reads the persisted config. Writing only on a real change keeps an unchanged subscription tick a no-op. Extracted
// here so the write path is unit-testable without a server/web harness.

import type { BoardConfig } from "../contract.ts";
import type { BoardStore } from "../store.ts";

/** Persist the owner's board config into the store when it differs from what's stored. Returns whether it wrote. */
export function syncBoardConfig(store: BoardStore, next: BoardConfig): boolean {
	if (JSON.stringify(store.config()) === JSON.stringify(next)) return false;
	store.setConfig(next);
	return true;
}
