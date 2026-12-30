// Reads the board's local owner token off the machine, never putting it on the wire or into any log/preference.
//
// `vb serve` signs a 30-day owner token for its `127.0.0.1` URL into
// `~/.config/board/local/<sha256(apiBase)[:32]>.json` (`{ url, token }`, mode 0600, viperfx-only). A program on forge
// reads that file and sends `Authorization: Bearer <token>` to the local board, authenticating as `local:user:viperfx`
// (the board owner). The token rotates on every `vb serve` restart, so callers re-read it per use (it is local and
// cheap). This module is pure and injectable (the file read is a parameter) so it unit-tests without touching disk.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** Expands a leading `~` (or `~/`) to the home dir; leaves every other path unchanged. */
export function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return `${home}/${path.slice(2)}`;
	return path;
}

/**
 * The default owner-token file path for an API base, matching `vb serve`'s naming: the sha256 of the base URL, hex,
 * first 32 chars, under `$XDG_CONFIG_HOME/board/local` (or `<home>/.config/board/local`).
 */
export function defaultTokenFilePath(apiBase: string, env: { home: string; configHome?: string | undefined }): string {
	const dir = `${env.configHome || `${env.home}/.config`}/board/local`;
	const name = createHash("sha256").update(apiBase).digest("hex").slice(0, 32);
	return `${dir}/${name}.json`;
}

/**
 * Resolves the owner-token file path: the configured override (with `~` expanded) when set, else the sha256 default for
 * the API base.
 */
export function resolveTokenFilePath(opts: {
	readonly apiBase: string;
	readonly tokenFilePath?: string | undefined;
	readonly home: string;
	readonly configHome?: string | undefined;
}): string {
	const override = opts.tokenFilePath?.trim();
	if (override) return expandHome(override, opts.home);
	return defaultTokenFilePath(opts.apiBase, { home: opts.home, configHome: opts.configHome });
}

/** Parses the token out of the `{ url, token }` JSON the board writes. Throws a clear error on a malformed file. */
export function parseTokenFile(contents: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(contents);
	} catch {
		throw new Error("viperfx.board: owner-token file is not valid JSON");
	}
	const token = (parsed as { token?: unknown } | null)?.token;
	if (typeof token !== "string" || token.length === 0) {
		throw new Error("viperfx.board: owner-token file has no `token`");
	}
	return token;
}

/** Reads and parses the owner token from `path`, via an injectable reader (defaults to a 0600 file read). */
export function readOwnerToken(path: string, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): string {
	let contents: string;
	try {
		contents = readFile(path);
	} catch {
		throw new Error(
			`viperfx.board: cannot read the board owner-token file at ${path} (is \`vb serve\` running on this machine?)`,
		);
	}
	return parseTokenFile(contents);
}
