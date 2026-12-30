// The owner-token file read: path derivation (default sha256 + override), `~` expansion, and parse/error handling.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import {
	defaultTokenFilePath,
	expandHome,
	parseTokenFile,
	readOwnerToken,
	resolveTokenFilePath,
} from "../src/token.ts";

const BASE = "http://127.0.0.1:4100/api/board";

it("expands a leading ~ to the home dir and leaves other paths alone", () => {
	assert.equal(expandHome("~", "/home/v"), "/home/v");
	assert.equal(expandHome("~/x/y.json", "/home/v"), "/home/v/x/y.json");
	assert.equal(expandHome("/abs/path.json", "/home/v"), "/abs/path.json");
	assert.equal(expandHome("rel/path.json", "/home/v"), "rel/path.json");
});

it("derives the default token path as sha256(base)[:32] under <config>/board/local", () => {
	const hash = createHash("sha256").update(BASE).digest("hex").slice(0, 32);
	assert.equal(defaultTokenFilePath(BASE, { home: "/home/v" }), `/home/v/.config/board/local/${hash}.json`);
	assert.equal(defaultTokenFilePath(BASE, { home: "/home/v", configHome: "/cfg" }), `/cfg/board/local/${hash}.json`);
	// Matches the live forge path for the real base.
	assert.equal(hash, "5b3792c75f15acecbc57e3a5d0df4c3c");
});

it("resolves the configured override (with ~ expanded) and falls back to the default", () => {
	assert.equal(
		resolveTokenFilePath({ apiBase: BASE, tokenFilePath: "~/custom.json", home: "/home/v" }),
		"/home/v/custom.json",
	);
	assert.equal(
		resolveTokenFilePath({ apiBase: BASE, tokenFilePath: "  ", home: "/home/v" }),
		defaultTokenFilePath(BASE, { home: "/home/v" }),
	);
	assert.equal(
		resolveTokenFilePath({ apiBase: BASE, home: "/home/v" }),
		defaultTokenFilePath(BASE, { home: "/home/v" }),
	);
});

it("parses the token out of the board's {url,token} JSON", () => {
	assert.equal(parseTokenFile(JSON.stringify({ url: BASE, token: "abc123" })), "abc123");
});

it("throws a clear error on malformed or tokenless files", () => {
	assert.throws(() => parseTokenFile("not json"), /not valid JSON/);
	assert.throws(() => parseTokenFile(JSON.stringify({ url: BASE })), /no `token`/);
	assert.throws(() => parseTokenFile(JSON.stringify({ token: "" })), /no `token`/);
});

it("reads the token via an injected reader, erroring when the file is unreadable", () => {
	assert.equal(
		readOwnerToken("/some/path.json", () => JSON.stringify({ token: "live-token" })),
		"live-token",
	);
	assert.throws(
		() =>
			readOwnerToken("/missing.json", () => {
				throw new Error("ENOENT");
			}),
		/cannot read the board owner-token file/,
	);
});
