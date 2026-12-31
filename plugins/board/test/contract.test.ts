// The BoardPreference migration: an older stored value (no `wakeBots` / `grokBotDir` / `catalogFile` /
// `forwardReplies` / `channelMode` / `fallbackChannel` / `showRailFold`) is filled in with waking + reply-forwarding
// on, the default (empty) bot dir and catalog file, per-project channels on with a `work` fallback, and the rail fold
// on, leaving earlier fields intact.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BoardPreference, DEFAULT_BOARD_CONFIG } from "../contract.ts";

it("the preference is v6 with a migration", () => {
	assert.equal(BoardPreference.version, 6);
	assert.equal(typeof BoardPreference.migrate, "function");
});

it("migrates a v1 value by adding the later fields (waking/forwarding on, per-project on, work fallback), keeping v1 fields", () => {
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
		channelMode: "project",
		fallbackChannel: "work",
		showRailFold: true,
	});
});

it("migrates a v4 value by adding channelMode (project) + fallbackChannel (work), keeping v4 fields", () => {
	const v4 = {
		enabled: true,
		boardUrl: "http://127.0.0.1:4100",
		channel: "work",
		tokenFilePath: "",
		profilePrefix: "pi",
		wakeBots: false,
		forwardReplies: false,
		grokBotDir: "~/bots",
		catalogFile: "~/cat.json",
	};
	assert.deepEqual(BoardPreference.migrate?.(v4, 4), {
		...v4,
		channelMode: "project",
		fallbackChannel: "work",
		showRailFold: true,
	});
});

it("preserves an explicit showRailFold=false across a migration", () => {
	assert.equal(BoardPreference.migrate?.({ showRailFold: false }, 5)?.showRailFold, false);
});

it("preserves explicit channelMode=flat and a custom fallbackChannel across a migration", () => {
	assert.equal(BoardPreference.migrate?.({ channelMode: "flat" }, 4)?.channelMode, "flat");
	assert.equal(BoardPreference.migrate?.({ fallbackChannel: "work/other" }, 4)?.fallbackChannel, "work/other");
	// An unknown channelMode falls back to the default; a blank fallback falls back to `work`.
	assert.equal(BoardPreference.migrate?.({ channelMode: "nonsense" }, 4)?.channelMode, "project");
	assert.equal(BoardPreference.migrate?.({ fallbackChannel: "  " }, 4)?.fallbackChannel, "work");
});

it("preserves explicit wakeBots=false / forwardReplies=false across a migration and tolerates an empty value", () => {
	assert.equal(BoardPreference.migrate?.({ wakeBots: false }, 1)?.wakeBots, false);
	assert.equal(BoardPreference.migrate?.({ forwardReplies: false }, 3)?.forwardReplies, false);
	assert.deepEqual(BoardPreference.migrate?.({}, 1), DEFAULT_BOARD_CONFIG);
	assert.deepEqual(BoardPreference.migrate?.(null, 1), DEFAULT_BOARD_CONFIG);
});
