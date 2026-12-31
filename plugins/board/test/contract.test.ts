// The BoardPreference v1 -> v2 migration: a stored v1 value (no `wakeBots` / `grokBotDir`) is filled in with waking on
// and the default (empty) bot dir, leaving the v1 fields intact.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BoardPreference, DEFAULT_BOARD_CONFIG } from "../contract.ts";

it("the preference is v2 with a migration", () => {
	assert.equal(BoardPreference.version, 2);
	assert.equal(typeof BoardPreference.migrate, "function");
});

it("migrates a v1 value by adding wakeBots (on) and grokBotDir (empty), keeping v1 fields", () => {
	const v1 = {
		enabled: true,
		boardUrl: "http://127.0.0.1:4100",
		channel: "work",
		tokenFilePath: "~/custom.json",
		profilePrefix: "pi",
	};
	const migrated = BoardPreference.migrate?.(v1, 1);
	assert.deepEqual(migrated, {
		...v1,
		wakeBots: true,
		grokBotDir: "",
	});
});

it("preserves an explicit wakeBots=false across a migration and tolerates an empty value", () => {
	assert.equal(BoardPreference.migrate?.({ wakeBots: false }, 1)?.wakeBots, false);
	assert.deepEqual(BoardPreference.migrate?.({}, 1), DEFAULT_BOARD_CONFIG);
	assert.deepEqual(BoardPreference.migrate?.(null, 1), DEFAULT_BOARD_CONFIG);
});
