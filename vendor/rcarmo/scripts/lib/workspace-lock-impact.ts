import { isDeepStrictEqual } from "node:util";

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** A version-only bump in a plugin workspace doesn't change any installed package resolution. */
export function workspaceVersionChanges(before: string, after: string): string[] | undefined {
	let oldLock: Record<string, unknown> | undefined;
	let newLock: Record<string, unknown> | undefined;
	try {
		oldLock = record(Bun.JSONC.parse(before));
		newLock = record(Bun.JSONC.parse(after));
	} catch {
		return undefined;
	}
	if (!oldLock || !newLock || !record(oldLock.packages) || !record(newLock.packages)) return undefined;
	const { workspaces: oldRows, ...oldResolutions } = oldLock;
	const { workspaces: newRows, ...newResolutions } = newLock;
	if (!isDeepStrictEqual(oldResolutions, newResolutions)) return undefined;
	const oldWorkspaces = record(oldRows);
	const newWorkspaces = record(newRows);
	if (!oldWorkspaces || !newWorkspaces || !record(oldWorkspaces[""]) || !record(newWorkspaces[""])) return undefined;
	const changed: string[] = [];
	for (const path of new Set([...Object.keys(oldWorkspaces), ...Object.keys(newWorkspaces)])) {
		const before = oldWorkspaces[path];
		const after = newWorkspaces[path];
		if (isDeepStrictEqual(before, after)) continue;
		const plugin = /^plugins\/([a-z][a-z0-9]*)$/.exec(path)?.[1];
		const old = record(before);
		const next = record(after);
		if (!plugin || !old || !next) return undefined;
		const { version: oldVersion, ...oldMetadata } = old;
		const { version: newVersion, ...newMetadata } = next;
		if (
			typeof oldVersion !== "string" ||
			typeof newVersion !== "string" ||
			!isDeepStrictEqual(oldMetadata, newMetadata)
		)
			return undefined;
		changed.push(plugin);
	}
	return changed.sort();
}
