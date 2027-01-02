// Server-side SHA-256 hashing, UTF-8 text validation, and optimistic concurrency checks for `rcarmo.flint`.

import { createHash } from "node:crypto";
import {
	appendedPath,
	BACKGROUND_CONTEXT,
	type Context,
	invalid,
	pathBelow,
	resolvedPath,
} from "@earendil-works/pi-roam/v1";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { FLINT_MAX_BYTES } from "./contract.ts";

/** Bound reads on the opened file, including the conflict check before a save. */
export async function readFlintSnapshot(env: Pick<MachineHost["env"], "openBinaryReader">, path: string, ctx: Context) {
	const opened = await env.openBinaryReader(path, { noFollow: true }, ctx);
	if (!opened.ok) {
		if (opened.error.code === "not_found") return undefined;
		throw invalid("args", `Cannot open "${path}": ${opened.error.message}`);
	}
	const reader = opened.value;
	try {
		const info = await reader.info(ctx);
		if (!info.ok) throw invalid("args", `Cannot stat "${path}": ${info.error.message}`);
		if (info.value.size > FLINT_MAX_BYTES) throw invalid("args", "File exceeds the 4 MiB note size limit.");
		const result = await reader.read(0, info.value.size + 1, ctx);
		if (!result.ok) throw invalid("args", `Cannot read "${path}": ${result.error.message}`);
		if (result.value.byteLength !== info.value.size)
			throw invalid("args", "File size changed during the read. Try again.");
		return { bytes: result.value, mtimeMs: info.value.mtimeMs };
	} finally {
		await reader.close(BACKGROUND_CONTEXT);
	}
}

export function computeContentSha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Decodes UTF-8 strictly (`fatal: true`), rejecting binary buffers or files above `FLINT_MAX_BYTES`. */
export function decodeEditableUtf8(bytes: Uint8Array): string {
	if (bytes.byteLength > FLINT_MAX_BYTES) {
		throw new Error(`File exceeds the 4 MiB note size limit (${bytes.byteLength} bytes).`);
	}
	// Reject NUL bytes early (binary files).
	for (let i = 0; i < Math.min(bytes.length, 8192); i += 1) {
		if (bytes[i] === 0) {
			throw new Error("Binary file cannot be opened as UTF-8 text.");
		}
	}
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error("File is not valid UTF-8 text.");
	}
}

/** The root is already canonical and authorised. Check entries without following
 * links, including when a new target or some parent folders do not exist yet. */
export async function inspectVaultEntry(
	env: Pick<MachineHost["env"], "fileInfo">,
	root: string,
	raw: string,
	ctx: Context,
) {
	const path = resolvedPath(root, raw);
	const names = path && pathBelow(root, path);
	if (!path || !names?.length || raw.includes("\0") || raw.split(/[\\/]/).includes(".."))
		throw invalid("args", "Flint only changes entries inside the vault.");
	let current = root;
	for (const name of names) {
		current = appendedPath(current, name)!;
		const info = await env.fileInfo(current, ctx);
		if (!info.ok) {
			if (info.error.code === "not_found") return { path, info: undefined };
			throw invalid("args", `Cannot inspect "${current}": ${info.error.message}`);
		}
		if (info.value.kind === "symlink")
			throw invalid("args", "Flint does not change symbolic links or their contents.");
		if (current === path) return { path, info: info.value };
		if (info.value.kind !== "directory") throw invalid("args", `"${current}" is not a folder.`);
	}
	throw invalid("args", "Invalid vault path.");
}
