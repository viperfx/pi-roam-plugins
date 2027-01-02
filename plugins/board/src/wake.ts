// Wakes a Grok roster bot when a task is delegated to it: a plain HTTPS POST to that bot's per-bot Cursor automation
// webhook is a doorbell — the bot then pulls the task off the board itself; the body is only a nudge. The webhook URL
// and routine key live on the machine (never on the wire from here, never logged/returned): per-bot env files under a
// base dir (default `~/.config/grok-bot`), e.g. `last30days.env` with `LAST30DAYS_WEBHOOK_URL` / `LAST30DAYS_ROUTINE_KEY`
// (and plain `WEBHOOK_URL` / `ROUTINE_KEY` accepted as a fallback in the same file). This module is pure and injectable
// (the file read and `fetch` are parameters) so it unit-tests without disk or network, and STRICTLY FAIL-OPEN: any
// error (no file for the bot, missing keys, non-2xx, timeout, network) yields `false`, never a throw — the task is
// already on the board and the owner can nudge manually.

import { readFileSync } from "node:fs";

/** Expands a leading `~` (or `~/`) to the home dir; leaves every other path unchanged. */
export function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return `${home}/${path.slice(2)}`;
	return path;
}

/** The default base dir holding per-bot webhook config files (`~` expanded at read time). */
export const DEFAULT_GROK_BOT_DIR = "~/.config/grok-bot";
/** The per-request HTTP deadline for the wake POST: short, so a slow/hung webhook never delays the delegate. */
export const WAKE_TIMEOUT_MS = 4_000;

/** The resolved per-bot webhook secret, read off the machine — never logged, returned, or stored in a preference. */
export interface BotWebhook {
	readonly url: string;
	readonly key: string;
}

/** Derives a bot's env-var prefix: upper-cased, every non-alphanumeric run folded to `_` (e.g. `last30days` -> `LAST30DAYS`). */
export function botEnvPrefix(bot: string): string {
	return bot.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** Resolves the base dir holding the per-bot webhook config (and the catalog): the override or the default, `~` expanded, trailing slashes trimmed. */
export function resolveGrokBotDir(opts: { readonly baseDir?: string | undefined; readonly home: string }): string {
	return expandHome(opts.baseDir?.trim() || DEFAULT_GROK_BOT_DIR, opts.home).replace(/\/+$/, "");
}

/** Resolves a bot's config file path: `<baseDir or default>/<bot>.env`, with `~` expanded. */
export function resolveBotConfigPath(opts: {
	readonly bot: string;
	readonly baseDir?: string | undefined;
	readonly home: string;
}): string {
	return `${resolveGrokBotDir({ baseDir: opts.baseDir, home: opts.home })}/${opts.bot}.env`;
}

/** A minimal `.env` parser: `KEY=VALUE` lines, `#` comments and blanks skipped, optional `export`, surrounding quotes stripped. */
function parseEnv(contents: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const raw of contents.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq === -1) continue;
		const key = line
			.slice(0, eq)
			.trim()
			.replace(/^export\s+/, "");
		let value = line.slice(eq + 1).trim();
		if (
			value.length >= 2 &&
			((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
		) {
			value = value.slice(1, -1);
		}
		if (key) out[key] = value;
	}
	return out;
}

/**
 * Parses a bot's webhook from its env file contents: the prefixed `<PREFIX>_WEBHOOK_URL` / `<PREFIX>_ROUTINE_KEY`, with
 * plain `WEBHOOK_URL` / `ROUTINE_KEY` accepted as a fallback in the same file. Returns `null` when either is absent.
 */
export function parseBotConfig(contents: string, bot: string): BotWebhook | null {
	const env = parseEnv(contents);
	const prefix = botEnvPrefix(bot);
	const url = env[`${prefix}_WEBHOOK_URL`] ?? env.WEBHOOK_URL;
	const key = env[`${prefix}_ROUTINE_KEY`] ?? env.ROUTINE_KEY;
	if (!url || !key) return null;
	return { url, key };
}

/**
 * Reads a bot's webhook config off the machine, via an injectable reader. Returns `null` (never throws) when the bot
 * name is unsafe for a path, the file is missing/unreadable, or it lacks either key.
 */
export function readBotConfig(opts: {
	readonly bot: string;
	readonly baseDir?: string | undefined;
	readonly home: string;
	readonly readFile?: (path: string) => string;
}): BotWebhook | null {
	// Guard against path traversal: a bot name is a plain roster handle, never a path.
	if (!/^[A-Za-z0-9._-]+$/.test(opts.bot) || opts.bot.includes("..")) return null;
	const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
	const path = resolveBotConfigPath({ bot: opts.bot, baseDir: opts.baseDir, home: opts.home });
	let contents: string;
	try {
		contents = read(path);
	} catch {
		return null;
	}
	return parseBotConfig(contents, opts.bot);
}

/**
 * The doorbell body POSTed to a bot's webhook. It carries the whole task natively: the `task` text to do, the
 * single-use `callbackUrl` + `nonce` to POST the result back to Pi (`{ nonce, taskId, result | error }`), and the
 * `taskId`. There is no board to pull from — everything the bot needs is in this body. The nonce is a single-use
 * capability issued per task; it is never logged.
 */
export function buildWakeBody(args: {
	readonly bot: string;
	readonly taskId: string;
	readonly task?: string | undefined;
	readonly callbackUrl?: string | undefined;
	readonly nonce?: string | undefined;
}): Record<string, unknown> {
	return {
		source: "roam-board",
		taskId: args.taskId,
		// Delivery credentials FIRST: a webhook host that truncates a large body cuts the TAIL, so keeping the small,
		// fixed-size callbackUrl + nonce ahead of the (possibly huge) task text guarantees the bot can always post its
		// result back. Only the trailing task text risks being cut — never the ability to reply.
		...(args.callbackUrl !== undefined ? { callbackUrl: args.callbackUrl } : {}),
		...(args.nonce !== undefined ? { nonce: args.nonce } : {}),
		text: `New task for bot=${args.bot}. The work to do is in the "task" field. Do it, then POST your result to callbackUrl with body {"nonce","taskId","result"} (or {"error"}).`,
		// The actual task text travels LAST so that if anything is truncated it is the task, never the credentials.
		...(args.task !== undefined ? { task: args.task } : {}),
	};
}

/**
 * POSTs the wake doorbell to a bot's webhook with a short deadline. Returns whether the webhook answered 2xx. Throws
 * only on a true transport error (caught by `wakeBot`); the URL/key are never logged.
 */
export async function postWake(opts: {
	readonly config: BotWebhook;
	readonly body: unknown;
	readonly fetchImpl?: typeof fetch;
	readonly timeoutMs?: number;
}): Promise<boolean> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const controller = opts.timeoutMs !== undefined ? new AbortController() : undefined;
	const timer =
		controller && opts.timeoutMs !== undefined ? setTimeout(() => controller.abort(), opts.timeoutMs) : undefined;
	try {
		const res = await fetchImpl(opts.config.url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${opts.config.key}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(opts.body),
			signal: controller?.signal,
		});
		return res.ok;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Wakes a bot for a delegated task: resolve its webhook config off the machine, then POST the doorbell. STRICTLY
 * FAIL-OPEN — returns `false` on any error (no config, missing keys, non-2xx, timeout, network) and never throws, so a
 * wake can never fail or delay the delegate. Returns `true` only when the webhook answered 2xx.
 */
export async function wakeBot(opts: {
	readonly bot: string;
	readonly taskId: string;
	/** The task text to carry in the native wake body, so the bot can work without board access. */
	readonly task?: string | undefined;
	readonly baseDir?: string | undefined;
	readonly home: string;
	/** The native callback URL to include in the wake body; omit (with `nonce`) to leave the body unchanged. */
	readonly callbackUrl?: string | undefined;
	/** The single-use native callback nonce to include in the wake body; omit (with `callbackUrl`) to leave it unchanged. */
	readonly nonce?: string | undefined;
	readonly readFile?: (path: string) => string;
	readonly fetchImpl?: typeof fetch;
	readonly timeoutMs?: number;
}): Promise<boolean> {
	try {
		const config = readBotConfig({
			bot: opts.bot,
			baseDir: opts.baseDir,
			home: opts.home,
			...(opts.readFile ? { readFile: opts.readFile } : {}),
		});
		if (!config) return false;
		return await postWake({
			config,
			body: buildWakeBody({
				bot: opts.bot,
				taskId: opts.taskId,
				...(opts.task !== undefined ? { task: opts.task } : {}),
				...(opts.callbackUrl !== undefined ? { callbackUrl: opts.callbackUrl } : {}),
				...(opts.nonce !== undefined ? { nonce: opts.nonce } : {}),
			}),
			...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
			timeoutMs: opts.timeoutMs ?? WAKE_TIMEOUT_MS,
		});
	} catch {
		return false;
	}
}
