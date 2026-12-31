// The bot catalog: a NON-SECRET description of each roster bot — its purpose and how to task it — so a delegating
// agent knows which bot to pick and how to frame the task. The catalog is a plain JSON file at
// `<grokBotDir>/catalog.json` (the same base dir the per-bot webhook `.env` files live in), read FRESH per call on the
// server. It holds NO secrets (the webhook URL/key stay in the per-bot `.env` files, read by `src/wake.ts`).
//
// This module is pure and injectable (the catalog read, the dir listing, and the per-bot config read are parameters)
// so it unit-tests without disk, and STRICTLY FAIL-OPEN: a missing or invalid catalog file yields an empty catalog,
// never a throw.

import { readdirSync, readFileSync } from "node:fs";
import { expandHome } from "./token.ts";
import { type BotWebhook, readBotConfig, resolveGrokBotDir } from "./wake.ts";

/** The default catalog filename, resolved relative to the grok-bot dir. */
export const DEFAULT_CATALOG_FILENAME = "catalog.json";

/** A single catalog entry: what the bot is for and how to task it. Strings only; never a secret. */
export interface CatalogEntry {
	readonly name: string;
	readonly purpose: string;
	readonly taskHint: string;
}

/** The whole catalog, keyed by bot slug. */
export type BotCatalog = Readonly<Record<string, CatalogEntry>>;

/** A bot as `listBots` reports it: its catalog detail (empty strings when absent) and whether it has a readable webhook. */
export interface BotListing {
	readonly slug: string;
	readonly name: string;
	readonly purpose: string;
	readonly taskHint: string;
	/** True when the bot has a readable per-bot webhook config (URL + key) via the same resolution `src/wake.ts` uses. */
	readonly wired: boolean;
}

/**
 * Resolves the catalog file path: the configured `catalogFile` override (with `~` expanded) when set, else
 * `<grokBotDir or default>/catalog.json`.
 */
export function resolveCatalogPath(opts: {
	readonly catalogFile?: string | undefined;
	readonly grokBotDir?: string | undefined;
	readonly home: string;
}): string {
	const override = opts.catalogFile?.trim();
	if (override) return expandHome(override, opts.home);
	return `${resolveGrokBotDir({ baseDir: opts.grokBotDir, home: opts.home })}/${DEFAULT_CATALOG_FILENAME}`;
}

/**
 * Parses the catalog JSON. STRICTLY FAIL-OPEN: invalid JSON, a non-object top level, or an array all yield an empty
 * catalog. Each entry's `name` / `purpose` / `taskHint` default to `""` when missing or not a string; non-object
 * entries are skipped.
 */
export function parseCatalog(contents: string): BotCatalog {
	let parsed: unknown;
	try {
		parsed = JSON.parse(contents);
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const out: Record<string, CatalogEntry> = {};
	for (const [slug, raw] of Object.entries(parsed as Record<string, unknown>)) {
		if (!slug || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const e = raw as Record<string, unknown>;
		out[slug] = {
			name: typeof e.name === "string" ? e.name : "",
			purpose: typeof e.purpose === "string" ? e.purpose : "",
			taskHint: typeof e.taskHint === "string" ? e.taskHint : "",
		};
	}
	return out;
}

/**
 * Reads and parses the catalog off the machine, via an injectable reader. STRICTLY FAIL-OPEN: a missing or unreadable
 * file yields an empty catalog, never a throw.
 */
export function readCatalog(opts: {
	readonly catalogFile?: string | undefined;
	readonly grokBotDir?: string | undefined;
	readonly home: string;
	readonly readFile?: (path: string) => string;
}): BotCatalog {
	const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
	const path = resolveCatalogPath({ catalogFile: opts.catalogFile, grokBotDir: opts.grokBotDir, home: opts.home });
	let contents: string;
	try {
		contents = read(path);
	} catch {
		return {};
	}
	return parseCatalog(contents);
}

/**
 * Lists every known bot: the union of the catalog and the bots with a readable webhook `.env` in the grok-bot dir,
 * sorted by slug. A catalog entry is listed even when unwired; a wired bot with no catalog entry is listed with empty
 * detail. `wired` reuses `readBotConfig` (the same resolution the wake path uses). Pure and injectable — the catalog
 * read, the dir listing, and the per-bot config read are parameters, so it unit-tests without disk. FAIL-OPEN: an
 * unreadable dir contributes no wired bots.
 */
export function listBots(opts: {
	readonly grokBotDir?: string | undefined;
	readonly home: string;
	readonly catalogFile?: string | undefined;
	readonly readFile?: (path: string) => string;
	readonly listDir?: (path: string) => string[];
	readonly readBotConfigImpl?: (bot: string) => BotWebhook | null;
}): BotListing[] {
	const catalog = readCatalog({
		catalogFile: opts.catalogFile,
		grokBotDir: opts.grokBotDir,
		home: opts.home,
		...(opts.readFile ? { readFile: opts.readFile } : {}),
	});

	const dir = resolveGrokBotDir({ baseDir: opts.grokBotDir, home: opts.home });
	const listDir = opts.listDir ?? ((p: string) => readdirSync(p));
	let names: string[] = [];
	try {
		names = listDir(dir);
	} catch {
		names = [];
	}
	const envSlugs = names.filter((n) => n.endsWith(".env")).map((n) => n.slice(0, -4));

	const readCfg =
		opts.readBotConfigImpl ??
		((bot: string) =>
			readBotConfig({
				bot,
				baseDir: opts.grokBotDir,
				home: opts.home,
				...(opts.readFile ? { readFile: opts.readFile } : {}),
			}));

	const wired = new Set<string>();
	for (const slug of envSlugs) {
		if (readCfg(slug)) wired.add(slug);
	}

	const slugs = [...new Set([...Object.keys(catalog), ...wired])].sort();
	return slugs.map((slug) => {
		const entry = catalog[slug];
		return {
			slug,
			name: entry?.name ?? "",
			purpose: entry?.purpose ?? "",
			taskHint: entry?.taskHint ?? "",
			wired: wired.has(slug),
		};
	});
}

/**
 * Whether a bot is known: it has a catalog entry OR a readable webhook `.env`. Derived from `listBots`, so it uses the
 * same union and the same wired resolution. Returns the matching listing when known (for its `taskHint`), else `null`.
 */
export function findBot(listing: readonly BotListing[], bot: string): BotListing | null {
	return listing.find((b) => b.slug === bot) ?? null;
}

/** The refusal payload for a delegate naming an unknown bot: a clear message plus the known slugs the caller can pick. */
export interface BotRefusal {
	readonly error: string;
	readonly knownBots: string[];
}

/**
 * Builds the non-throwing refusal for a delegate whose `bot` is unknown (no catalog entry and no webhook `.env`): a
 * clear message naming the known slugs, so the caller can pick one or call `list_bots`. No task is created.
 */
export function refuseUnknownBot(bot: string, listing: readonly BotListing[]): BotRefusal {
	const knownBots = listing.map((b) => b.slug);
	const error =
		`viperfx.board: unknown bot "${bot}" — it has no catalog entry and no webhook config. ` +
		(knownBots.length > 0
			? `Known bots: ${knownBots.join(", ")}. Call list_bots for each bot's purpose and how to task it.`
			: "No bots are configured. Call list_bots.");
	return { error, knownBots };
}
