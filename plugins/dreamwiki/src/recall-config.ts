// Reading the Hindsight bearer token from an on-machine file, kept out of the config, the wire, the UI and the logs.
//
// The recall config stores only the key-file PATH and the env-var NAME (see `RecallConfig`). The worker reads the
// value locally from that file (the machine the session runs on is the machine the key lives on) and hands it straight
// to the HTTP client. The value is never persisted, never sent over a remote, and never printed. The file is a shell
// env file of `KEY=value` lines (e.g. `~/.config/hindsight/api.env`), as `~/.config/hindsight/api.env` is on forge.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Expand a leading `~` / `~/` to the home directory; other paths are returned unchanged. */
export function expandHome(path: string, home: string = homedir()): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
}

/**
 * Parse one `KEY=value` from an env-file's text: the last assignment of `name` wins, surrounding quotes and a trailing
 * `export ` prefix are stripped, blank lines and `#` comments are ignored. Returns `undefined` when absent or empty.
 * Pure (takes the file text), so the parsing is unit-testable without touching the filesystem.
 */
export function parseEnvValue(text: string, name: string): string | undefined {
	let found: string | undefined;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim().replace(/^export\s+/, "");
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		if (line.slice(0, eq).trim() !== name) continue;
		let value = line.slice(eq + 1).trim();
		if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
			value = value.slice(1, -1);
		}
		if (value) found = value;
	}
	return found;
}

/**
 * Read the bearer token named `envName` from the env file at `path` (`~` expanded). Returns `undefined` on any failure
 * (missing file, unreadable, name absent) so the caller fails open and injects nothing. Never throws, never logs the
 * value.
 */
export function readApiKey(path: string, envName: string): string | undefined {
	try {
		return parseEnvValue(readFileSync(expandHome(path), "utf8"), envName);
	} catch {
		return undefined;
	}
}
