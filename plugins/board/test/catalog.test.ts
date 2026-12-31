// The bot catalog: path resolution, fail-open parse (valid / missing / invalid), and the `listBots` union of catalog
// and wired bots (slug-only when no catalog entry, `wired` reflecting a readable webhook `.env`), sorted by slug.

import assert from "node:assert/strict";
import { it } from "node:test";
import { findBot, listBots, parseCatalog, readCatalog, refuseUnknownBot, resolveCatalogPath } from "../src/catalog.ts";

const VALID = JSON.stringify({
	last30days: { name: "Last 30 Days research", purpose: "Researches reception.", taskHint: "Send a topic." },
	"mcp-idea-scout": { name: "MCP Idea Scout", purpose: "Vets ideas.", taskHint: "Send an idea." },
});

it("resolves the catalog path as <grokBotDir or default>/catalog.json with ~ expanded", () => {
	assert.equal(resolveCatalogPath({ home: "/home/v" }), "/home/v/.config/grok-bot/catalog.json");
	assert.equal(
		resolveCatalogPath({ grokBotDir: "~/custom/dir/", home: "/home/v" }),
		"/home/v/custom/dir/catalog.json",
	);
});

it("honours a catalogFile override (~ expanded) over the grokBotDir default", () => {
	assert.equal(
		resolveCatalogPath({ catalogFile: "~/other/bots.json", grokBotDir: "/ignored", home: "/home/v" }),
		"/home/v/other/bots.json",
	);
});

it("parses a valid catalog, defaulting missing/non-string fields to empty strings", () => {
	const cat = parseCatalog(VALID);
	assert.deepEqual(cat.last30days, {
		name: "Last 30 Days research",
		purpose: "Researches reception.",
		taskHint: "Send a topic.",
	});
	// Missing fields and non-string values default to "".
	const partial = parseCatalog(JSON.stringify({ x: { name: "X" }, y: { purpose: 5, taskHint: null } }));
	assert.deepEqual(partial.x, { name: "X", purpose: "", taskHint: "" });
	assert.deepEqual(partial.y, { name: "", purpose: "", taskHint: "" });
});

it("parseCatalog fails open to {} on invalid JSON, a non-object, or an array", () => {
	assert.deepEqual(parseCatalog("not json {"), {});
	assert.deepEqual(parseCatalog("42"), {});
	assert.deepEqual(parseCatalog('"a string"'), {});
	assert.deepEqual(parseCatalog("[1,2,3]"), {});
	assert.deepEqual(parseCatalog("null"), {});
	// Non-object entries are skipped, not thrown on.
	assert.deepEqual(parseCatalog(JSON.stringify({ ok: { name: "K" }, bad: "nope", arr: [] })), {
		ok: { name: "K", purpose: "", taskHint: "" },
	});
});

it("readCatalog returns the parsed catalog via an injected reader", () => {
	const cat = readCatalog({
		home: "/home/v",
		readFile: (p) => {
			assert.equal(p, "/home/v/.config/grok-bot/catalog.json");
			return VALID;
		},
	});
	assert.equal(Object.keys(cat).length, 2);
});

it("readCatalog fails open to {} when the file is missing/unreadable", () => {
	const cat = readCatalog({
		home: "/home/v",
		readFile: () => {
			throw new Error("ENOENT");
		},
	});
	assert.deepEqual(cat, {});
});

it("listBots unions catalog + wired bots, sorted by slug, with correct wired flags", () => {
	// Wired: last30days (in catalog) + grok (not in catalog). zeta is in the catalog but unwired.
	const wired = new Set(["last30days", "grok"]);
	const catalog = JSON.stringify({
		last30days: { name: "Last 30 Days research", purpose: "Research.", taskHint: "Send a topic." },
		zeta: { name: "Zeta", purpose: "Z.", taskHint: "Zz." },
	});
	const bots = listBots({
		home: "/home/v",
		readFile: () => catalog,
		listDir: () => ["last30days.env", "grok.env", "catalog.json", "README"],
		readBotConfigImpl: (bot) => (wired.has(bot) ? { url: "https://h", key: "k" } : null),
	});
	assert.deepEqual(
		bots.map((b) => b.slug),
		["grok", "last30days", "zeta"],
	);
	// grok: wired, no catalog entry -> slug only, empty detail.
	assert.deepEqual(findBot(bots, "grok"), { slug: "grok", name: "", purpose: "", taskHint: "", wired: true });
	// last30days: wired AND catalog-described.
	assert.deepEqual(findBot(bots, "last30days"), {
		slug: "last30days",
		name: "Last 30 Days research",
		purpose: "Research.",
		taskHint: "Send a topic.",
		wired: true,
	});
	// zeta: catalog-described but unwired (no .env).
	assert.equal(findBot(bots, "zeta")?.wired, false);
});

it("listBots marks a catalog bot unwired when its .env is unreadable", () => {
	const bots = listBots({
		home: "/home/v",
		readFile: () => JSON.stringify({ last30days: { name: "L", purpose: "p", taskHint: "h" } }),
		listDir: () => ["last30days.env"],
		readBotConfigImpl: () => null, // no readable webhook
	});
	assert.equal(bots.length, 1);
	assert.equal(bots[0]?.wired, false);
});

it("listBots fails open to just the catalog when the dir listing throws", () => {
	const bots = listBots({
		home: "/home/v",
		readFile: () => JSON.stringify({ zeta: { name: "Zeta", purpose: "Z.", taskHint: "Zz." } }),
		listDir: () => {
			throw new Error("ENOENT");
		},
		readBotConfigImpl: () => ({ url: "https://h", key: "k" }),
	});
	assert.deepEqual(
		bots.map((b) => b.slug),
		["zeta"],
	);
	assert.equal(bots[0]?.wired, false);
});

it("refuseUnknownBot: delegate error names the unknown bot and lists the known slugs", () => {
	const listing = listBots({
		home: "/home/v",
		readFile: () => JSON.stringify({ last30days: { name: "L", purpose: "p", taskHint: "h" } }),
		listDir: () => ["grok.env"],
		readBotConfigImpl: (bot) => (bot === "grok" ? { url: "https://h", key: "k" } : null),
	});
	// "made-up" is neither in the catalog nor wired -> findBot is null (the delegate would refuse).
	assert.equal(findBot(listing, "made-up"), null);
	const refusal = refuseUnknownBot("made-up", listing);
	assert.deepEqual(refusal.knownBots, ["grok", "last30days"]);
	assert.match(refusal.error, /unknown bot "made-up"/);
	assert.match(refusal.error, /Known bots: grok, last30days/);
	assert.match(refusal.error, /list_bots/);
});

it("refuseUnknownBot: message points to list_bots when nothing is configured", () => {
	const refusal = refuseUnknownBot("x", []);
	assert.deepEqual(refusal.knownBots, []);
	assert.match(refusal.error, /No bots are configured/);
});

it("listBots returns [] when there is no catalog and no wired bot", () => {
	const bots = listBots({
		home: "/home/v",
		readFile: () => {
			throw new Error("ENOENT");
		},
		listDir: () => [],
	});
	assert.deepEqual(bots, []);
});
