// Retained versions live in `.stversions` inside a synced folder. Syncthing archives a
// file when another device replaces or deletes it. This module lists those copies and
// restores one to a new path. It never overwrites a file and never follows a link.

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, opendir, realpath, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, posix, relative, sep } from "node:path";
import { contains } from "./manager.ts";

export const VERSIONS_DIR = ".stversions";
const MAX_LISTED = 500;
const MAX_VISITED = 5000;
const MAX_DEPTH = 16;
const TAG = /~(\d{8}-\d{6})(?=\.[^./]*$|$)/;

export type RetainedVersion = {
	/** The copy's path relative to `.stversions`, as restore expects it. */
	readonly version: string;
	/** The original file's path relative to the folder. */
	readonly original: string;
	/** When Syncthing archived it, as `YYYY-MM-DDTHH:MM:SS` in the daemon's local time, or empty for an untagged copy. */
	readonly archived: string;
	readonly size: number;
};

function refused(): Error {
	return new Error("Choose a retained version and a destination inside this folder, without links or hidden folders.");
}

function cleanRelative(path: string, allowHidden: boolean): string {
	if (!path || path.length > 4096 || path.startsWith("/") || path.includes("\\") || path.includes("\0"))
		throw refused();
	const parts = path.split("/");
	if (
		parts.some(
			(part) =>
				!part ||
				part === "." ||
				part === ".." ||
				part.trim() !== part ||
				/\p{Cc}/u.test(part) ||
				(!allowHidden && part.startsWith(".")),
		)
	)
		throw refused();
	return parts.join(sep);
}

/** Check every existing component below `base` is a real directory, never a link. */
async function realDirectories(base: string, relativeDir: string): Promise<void> {
	let current = base;
	const top = await lstat(base).catch(() => undefined);
	if (!top?.isDirectory()) throw refused();
	for (const part of relativeDir ? relativeDir.split(sep) : []) {
		current = join(current, part);
		const stat = await lstat(current).catch(() => undefined);
		if (!stat?.isDirectory()) throw refused();
	}
}

function originalOf(version: string): { original: string; archived: string } {
	const name = basename(version);
	const match = TAG.exec(name);
	const original = match ? name.replace(match[0], "") : name;
	const tag = match?.[1];
	const archived = tag
		? `${tag.slice(0, 4)}-${tag.slice(4, 6)}-${tag.slice(6, 8)}T${tag.slice(9, 11)}:${tag.slice(11, 13)}:${tag.slice(13, 15)}`
		: "";
	const dir = dirname(version);
	return { original: dir === "." ? original : posix.join(dir.split(sep).join("/"), original), archived };
}

/** List retained copies under `.stversions`, optionally below one original path. Bounded, no links followed. */
export async function listVersions(
	syncRoot: string,
	folder: string,
	under = "",
): Promise<{ versions: RetainedVersion[]; truncated: boolean }> {
	await insideRoot(syncRoot, folder);
	const root = join(folder, VERSIONS_DIR);
	const start = under ? cleanRelative(under, false) : "";
	const prefix = start.split(sep).join("/");
	const stat = await lstat(root).catch(() => undefined);
	if (!stat) return { versions: [], truncated: false };
	if (!stat.isDirectory()) throw refused();
	const versions: RetainedVersion[] = [];
	let visited = 0;
	let truncated = false;
	const walk = async (dir: string, depth: number): Promise<void> => {
		if (truncated) return;
		if (depth > MAX_DEPTH) {
			truncated = true;
			return;
		}
		const handle = await opendir(join(root, dir)).catch(() => undefined);
		if (!handle) return;
		const names: { name: string; directory: boolean; file: boolean }[] = [];
		let budget = false;
		try {
			for await (const entry of handle) {
				if (++visited > MAX_VISITED) {
					budget = true;
					break;
				}
				names.push({ name: entry.name, directory: entry.isDirectory(), file: entry.isFile() });
			}
		} finally {
			await handle.close().catch(() => undefined);
		}
		// Process what was read before stopping, files first, so a large archive still answers
		// its first rows even when a subdirectory would use up the budget.
		names.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of names) {
			if (!entry.file) continue;
			if (versions.length >= MAX_LISTED) {
				truncated = true;
				return;
			}
			const rel = dir ? join(dir, entry.name) : entry.name;
			const { original, archived } = originalOf(rel);
			if (prefix && original !== prefix && !original.startsWith(`${prefix}/`)) continue;
			const info = await lstat(join(root, rel)).catch(() => undefined);
			if (!info?.isFile()) continue;
			versions.push({ version: rel.split(sep).join("/"), original, archived, size: info.size });
		}
		for (const entry of names) {
			if (!entry.directory) continue;
			// Out of enumeration budget: stop descending, but keep the rows already found.
			if (visited > MAX_VISITED || versions.length >= MAX_LISTED) {
				truncated = true;
				return;
			}
			await walk(dir ? join(dir, entry.name) : entry.name, depth + 1);
		}
		if (budget) truncated = true;
	};
	// Start where the originals below `under` keep their copies, without links on the way.
	let from = "";
	let depth = 0;
	if (start) {
		const parts = start.split(sep);
		const dirOf = async (rel: string) =>
			(await lstat(join(root, rel)).catch(() => undefined))?.isDirectory() === true;
		const candidates = [start, parts.slice(0, -1).join(sep)].filter((rel) => rel);
		for (const candidate of candidates) {
			let ok = true;
			let walked = "";
			for (const part of candidate.split(sep)) {
				walked = walked ? join(walked, part) : part;
				if (!(await dirOf(walked))) {
					ok = false;
					break;
				}
			}
			if (ok) {
				from = candidate;
				depth = candidate.split(sep).length;
				break;
			}
		}
	}
	await walk(from, depth);
	return { versions, truncated };
}

/** The default new path for a restored copy: `name.restored-<tag>.ext` beside the original. */
export function restoredPath(version: string): string {
	const { original, archived } = originalOf(version.split("/").join(sep));
	const ext = extname(original);
	const stem = ext ? original.slice(0, -ext.length) : original;
	const tag = archived ? archived.replaceAll(/[-:]/g, "").replace("T", "-") : "copy";
	return `${stem}.restored-${tag}${ext}`;
}

export type RestorePlan = {
	readonly version: string;
	readonly to: string;
	readonly size: number;
	readonly fingerprint: string;
};

/** The folder must physically sit below the sync root, without links on the way. */
async function insideRoot(root: string, folder: string) {
	const [realRoot, realFolder] = await Promise.all([realpath(root), realpath(folder)]).catch(() => {
		throw refused();
	});
	if (realFolder !== folder || !contains(realRoot, realFolder) || realRoot === realFolder) throw refused();
}

/** Check a restore can run now and fingerprint its source and destination. Writes nothing. */
export async function planRestore(root: string, folder: string, version: string, to?: string): Promise<RestorePlan> {
	await insideRoot(root, folder);
	const source = cleanRelative(version, false);
	const target = cleanRelative(to ?? restoredPath(version), false);
	if (target.split(sep)[0] === VERSIONS_DIR) throw refused();
	await realDirectories(join(folder, VERSIONS_DIR), dirname(source) === "." ? "" : dirname(source));
	await realDirectories(folder, dirname(target) === "." ? "" : dirname(target));
	const from = join(folder, VERSIONS_DIR, source);
	const into = join(folder, target);
	if (!contains(folder, into) || contains(join(folder, VERSIONS_DIR), into)) throw refused();
	const info = await lstat(from).catch(() => undefined);
	if (!info?.isFile()) throw refused();
	if (await lstat(into).catch(() => undefined))
		throw new Error("The destination already exists. Choose a new path for the restored copy.");
	const fingerprint = createHash("sha256")
		.update(JSON.stringify([folder, source, target, info.size, info.mtimeMs, info.ino]))
		.digest("hex");
	return {
		version: source.split(sep).join("/"),
		to: relative(folder, into).split(sep).join("/"),
		size: info.size,
		fingerprint,
	};
}

/**
 * Copy a reviewed retained version to its new path if nothing changed since review. The copy
 * is written to a temporary name Syncthing ignores, checked, then published with a hard link,
 * which fails rather than replace a file that appeared meanwhile.
 */
export async function restoreVersion(
	root: string,
	folder: string,
	plan: RestorePlan,
	authorise?: () => Promise<void>,
): Promise<void> {
	const current = await planRestore(root, folder, plan.version, plan.to);
	if (current.fingerprint !== plan.fingerprint)
		throw new Error("The retained version or destination changed. Review the restore again.");
	const from = join(folder, VERSIONS_DIR, ...plan.version.split("/"));
	const into = join(folder, ...plan.to.split("/"));
	// Syncthing never syncs `.syncthing.*.tmp`, so a partial copy is never published.
	const temp = join(dirname(into), `.syncthing.${basename(into)}.${randomUUID()}.tmp`);
	const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
	let output: Awaited<ReturnType<typeof open>> | undefined;
	let written = 0;
	try {
		output = await open(
			temp,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		for (;;) {
			const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
			if (!bytesRead) break;
			let offset = 0;
			while (offset < bytesRead) {
				const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset);
				if (bytesWritten <= 0) throw new Error("The restored copy could not be written.");
				offset += bytesWritten;
			}
			written += bytesRead;
		}
		await output.sync();
		await output.close();
		output = undefined;
		if (written !== plan.size || (await lstat(temp)).size !== plan.size)
			throw new Error("The retained version changed while it was copied. Review the restore again.");
		// The last check before the copy becomes visible.
		await authorise?.();
		// A hard link never replaces: it fails if the destination appeared meanwhile.
		await link(temp, into).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "EEXIST")
				throw new Error("The destination already exists. Choose a new path for the restored copy.");
			throw error;
		});
	} finally {
		await output?.close().catch(() => undefined);
		await input.close();
		await unlink(temp).catch(() => undefined);
	}
}
