// The BoardPreference migration (native-only, v9): the external-board fields (boardUrl / channel / tokenFilePath /
// profilePrefix / boardWebUrl / forwardReplies / nativeCallback) are dropped, and every surviving field is kept or
// filled with its default.

import assert from "node:assert/strict";
import { it } from "node:test";
import { BoardPreference, DEFAULT_BOARD_CONFIG } from "../contract.ts";

it("the preference is v11 with a migration", () => {
	assert.equal(BoardPreference.version, 11);
	assert.equal(typeof BoardPreference.migrate, "function");
});

it("drops the external-board fields and fills defaults, keeping enabled", () => {
	const old = {
		enabled: true,
		boardUrl: "http://127.0.0.1:4100",
		channel: "work",
		tokenFilePath: "~/custom.json",
		profilePrefix: "pi",
		boardWebUrl: "https://forge.tail87a29.ts.net:4325",
		forwardReplies: false,
		nativeCallback: true,
	};
	assert.deepEqual(BoardPreference.migrate?.(old, 8), {
		enabled: true,
		channelMode: "project",
		fallbackChannel: "work",
		wakeBots: true,
		grokBotDir: "",
		catalogFile: "",
		showRailFold: true,
		resultsAsDocuments: true,
		minResultChars: 200,
		callbackBaseUrl: "https://forge.tail87a29.ts.net",
		staleHours: 24,
		taskTimeoutMinutes: 30,
	});
});

it("keeps the surviving fields across the migration", () => {
	const old = {
		enabled: true,
		channelMode: "flat",
		fallbackChannel: "work/other",
		wakeBots: false,
		grokBotDir: "~/bots",
		catalogFile: "~/cat.json",
		showRailFold: false,
		resultsAsDocuments: false,
		minResultChars: 500,
		callbackBaseUrl: "https://pi.example.ts.net",
		staleHours: 48,
		taskTimeoutMinutes: 45,
	};
	assert.deepEqual(BoardPreference.migrate?.(old, 8), old);
});

it("rejects a bad threshold, a blank fallback channel, an unknown channel mode, and a blank callback base URL", () => {
	assert.equal(BoardPreference.migrate?.({ minResultChars: -5 }, 8)?.minResultChars, 200);
	assert.equal(BoardPreference.migrate?.({ minResultChars: 0 }, 8)?.minResultChars, 0);
	assert.equal(BoardPreference.migrate?.({ fallbackChannel: "  " }, 8)?.fallbackChannel, "work");
	assert.equal(BoardPreference.migrate?.({ channelMode: "nonsense" }, 8)?.channelMode, "project");
	assert.equal(BoardPreference.migrate?.({ staleHours: -1 }, 8)?.staleHours, 24);
	assert.equal(BoardPreference.migrate?.({ staleHours: 0 }, 8)?.staleHours, 0);
	assert.equal(BoardPreference.migrate?.({ staleHours: 72 }, 8)?.staleHours, 72);
	assert.equal(BoardPreference.migrate?.({ taskTimeoutMinutes: -1 }, 8)?.taskTimeoutMinutes, 30);
	assert.equal(BoardPreference.migrate?.({ taskTimeoutMinutes: 0 }, 8)?.taskTimeoutMinutes, 0);
	assert.equal(BoardPreference.migrate?.({ taskTimeoutMinutes: 15 }, 8)?.taskTimeoutMinutes, 15);
	assert.equal(
		BoardPreference.migrate?.({ callbackBaseUrl: "  " }, 8)?.callbackBaseUrl,
		"https://forge.tail87a29.ts.net",
	);
	assert.equal(
		BoardPreference.migrate?.({ callbackBaseUrl: "https://pi.example.ts.net" }, 8)?.callbackBaseUrl,
		"https://pi.example.ts.net",
	);
});

it("an empty or null value migrates to the off-by-default config", () => {
	assert.deepEqual(BoardPreference.migrate?.({}, 8), DEFAULT_BOARD_CONFIG);
	assert.deepEqual(BoardPreference.migrate?.(null, 8), DEFAULT_BOARD_CONFIG);
});
