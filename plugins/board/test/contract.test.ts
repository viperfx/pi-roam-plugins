// The BoardPreference migration: an older stored value (no `wakeBots` / `grokBotDir` / `catalogFile`) is filled in with
// waking on and the default (empty) bot dir and catalog file, leaving the earlier fields intact.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BoardPreference, DEFAULT_BOARD_CONFIG } from "../contract.ts";

it("the preference is v3 with a migration", () => {
	assert.equal(BoardPreference.version, 3);
	assert.equal(typeof BoardPreference.migrate, "function");
});

it("migrates a v1 value by adding wakeBots (on), grokBotDir + catalogFile (empty), keeping v1 fields", () => {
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
		catalogFile: "",
	});
});

it("migrates a v2 value by adding catalogFile (empty), keeping wakeBots + grokBotDir", () => {
	const v2 = {
		enabled: true,
		boardUrl: "http://127.0.0.1:4100",
		channel: "work",
		tokenFilePath: "",
		profilePrefix: "pi",
		wakeBots: false,
		grokBotDir: "~/bots",
	};
	assert.deepEqual(BoardPreference.migrate?.(v2, 2), { ...v2, catalogFile: "" });
});

it("preserves an explicit wakeBots=false across a migration and tolerates an empty value", () => {
	assert.equal(BoardPreference.migrate?.({ wakeBots: false }, 1)?.wakeBots, false);
	assert.deepEqual(BoardPreference.migrate?.({}, 1), DEFAULT_BOARD_CONFIG);
	assert.deepEqual(BoardPreference.migrate?.(null, 1), DEFAULT_BOARD_CONFIG);
});
