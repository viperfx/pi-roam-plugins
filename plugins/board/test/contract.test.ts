// The BoardPreference migration: an older stored value (no `wakeBots` / `grokBotDir` / `catalogFile` / `forwardReplies`)
// is filled in with waking + reply-forwarding on and the default (empty) bot dir and catalog file, leaving the earlier
// fields intact.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BoardPreference, DEFAULT_BOARD_CONFIG } from "../contract.ts";

it("the preference is v4 with a migration", () => {
	assert.equal(BoardPreference.version, 4);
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
		forwardReplies: true,
		grokBotDir: "",
		catalogFile: "",
	});
});

it("migrates a v3 value by adding forwardReplies (on), keeping wakeBots + grokBotDir + catalogFile", () => {
	const v3 = {
		enabled: true,
		boardUrl: "http://127.0.0.1:4100",
		channel: "work",
		tokenFilePath: "",
		profilePrefix: "pi",
		wakeBots: false,
		grokBotDir: "~/bots",
		catalogFile: "~/cat.json",
	};
	assert.deepEqual(BoardPreference.migrate?.(v3, 3), { ...v3, forwardReplies: true });
});

it("preserves explicit wakeBots=false / forwardReplies=false across a migration and tolerates an empty value", () => {
	assert.equal(BoardPreference.migrate?.({ wakeBots: false }, 1)?.wakeBots, false);
	assert.equal(BoardPreference.migrate?.({ forwardReplies: false }, 3)?.forwardReplies, false);
	assert.deepEqual(BoardPreference.migrate?.({}, 1), DEFAULT_BOARD_CONFIG);
	assert.deepEqual(BoardPreference.migrate?.(null, 1), DEFAULT_BOARD_CONFIG);
});
