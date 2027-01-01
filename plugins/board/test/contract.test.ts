// The BoardPreference migration: an older stored value (no `wakeBots` / `grokBotDir` / `catalogFile` /
// `forwardReplies` / `channelMode` / `fallbackChannel` / `showRailFold` / `resultsAsDocuments` / `minResultChars` /
// `boardWebUrl` / `nativeCallback` / `callbackBaseUrl`) is filled in with waking + reply-forwarding on, the default
// (empty) bot dir and catalog file, per-project channels on with a `work` fallback, the rail fold on, result-documents
// on with the default threshold and the default tailnet board URL, the native callback OFF with the default front
// base, leaving earlier fields intact.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BoardPreference, DEFAULT_BOARD_CONFIG } from "../contract.ts";

it("the preference is v8 with a migration", () => {
	assert.equal(BoardPreference.version, 8);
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
		resultsAsDocuments: true,
		minResultChars: 200,
		boardWebUrl: "https://forge.tail87a29.ts.net:4325",
		nativeCallback: false,
		callbackBaseUrl: "https://forge.tail87a29.ts.net",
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
		resultsAsDocuments: true,
		minResultChars: 200,
		boardWebUrl: "https://forge.tail87a29.ts.net:4325",
		nativeCallback: false,
		callbackBaseUrl: "https://forge.tail87a29.ts.net",
	});
});

it("migrates a v6 value by adding the result-document fields, keeping v6 fields", () => {
	const migrated = BoardPreference.migrate?.({ showRailFold: false }, 6);
	assert.equal(migrated?.resultsAsDocuments, true);
	assert.equal(migrated?.minResultChars, 200);
	assert.equal(migrated?.boardWebUrl, "https://forge.tail87a29.ts.net:4325");
	assert.equal(migrated?.showRailFold, false);
});

it("preserves explicit result-document settings across a migration and rejects a bad threshold / blank web URL", () => {
	assert.equal(BoardPreference.migrate?.({ resultsAsDocuments: false }, 6)?.resultsAsDocuments, false);
	assert.equal(BoardPreference.migrate?.({ minResultChars: 0 }, 6)?.minResultChars, 0);
	assert.equal(BoardPreference.migrate?.({ minResultChars: 500 }, 6)?.minResultChars, 500);
	assert.equal(BoardPreference.migrate?.({ minResultChars: -5 }, 6)?.minResultChars, 200);
	assert.equal(
		BoardPreference.migrate?.({ boardWebUrl: "https://example.test" }, 6)?.boardWebUrl,
		"https://example.test",
	);
	assert.equal(
		BoardPreference.migrate?.({ boardWebUrl: "  " }, 6)?.boardWebUrl,
		"https://forge.tail87a29.ts.net:4325",
	);
});

it("migrates a v7 value by adding the native-callback fields (off, default front base), keeping v7 fields", () => {
	const migrated = BoardPreference.migrate?.({ resultsAsDocuments: false }, 7);
	assert.equal(migrated?.nativeCallback, false);
	assert.equal(migrated?.callbackBaseUrl, "https://forge.tail87a29.ts.net");
	assert.equal(migrated?.resultsAsDocuments, false);
});

it("preserves explicit native-callback settings across a migration and rejects a blank base URL", () => {
	assert.equal(BoardPreference.migrate?.({ nativeCallback: true }, 7)?.nativeCallback, true);
	assert.equal(
		BoardPreference.migrate?.({ callbackBaseUrl: "https://pi.example.ts.net" }, 7)?.callbackBaseUrl,
		"https://pi.example.ts.net",
	);
	assert.equal(
		BoardPreference.migrate?.({ callbackBaseUrl: "  " }, 7)?.callbackBaseUrl,
		"https://forge.tail87a29.ts.net",
	);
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
