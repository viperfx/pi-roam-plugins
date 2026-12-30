// The owner-preference -> store sync: it writes only when the config actually changed.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { DEFAULT_BOARD_CONFIG } from "../contract.ts";
import { syncBoardConfig } from "../src/pref-sync.ts";
import { BoardStore } from "../store.ts";

let dir: string;
let store: BoardStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "board-pref-"));
	store = new BoardStore(join(dir, "board.sqlite"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

it("writes the config when it differs from what's stored and reports it wrote", () => {
	const next = { ...DEFAULT_BOARD_CONFIG, enabled: true };
	assert.equal(syncBoardConfig(store, next), true);
	assert.deepEqual(store.config(), next);
});

it("is a no-op when the config is unchanged", () => {
	const next = { ...DEFAULT_BOARD_CONFIG, enabled: true, channel: "ops" };
	assert.equal(syncBoardConfig(store, next), true);
	assert.equal(syncBoardConfig(store, next), false);
});
