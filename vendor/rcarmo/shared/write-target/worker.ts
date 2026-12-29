import {
	type Context,
	invalid,
	lastName,
	parentPath,
	pathBelow,
	pathOf,
	pathParts,
	resolvedPath,
} from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";

type WriteEnv = Pick<ExecutionEnv, "canonicalPath" | "createDir" | "cwd" | "fileInfo" | "joinPath">;

function comparable(path: string): string {
	const normal = resolvedPath(path, "") ?? path;
	return pathParts(normal)?.rules.system === "windows" ? normal.toLowerCase() : normal;
}

async function containingWorkingFolder(env: WriteEnv, parent: string, ctx: Context): Promise<string | undefined> {
	if (pathBelow(env.cwd, parent) !== undefined) {
		const resolved = await env.canonicalPath(env.cwd, ctx);
		if (!resolved.ok) throw invalid("args", `Cannot resolve the working folder: ${resolved.error.message}`);
		return resolved.value;
	}
	const working = pathParts(env.cwd);
	const candidate = pathParts(parent);
	if (!working || !candidate || candidate.names.length < working.names.length) return undefined;
	const prefix = pathOf({ ...candidate, names: candidate.names.slice(0, working.names.length) });
	// Let the machine resolve a differently spelled prefix (including case on
	// a case-insensitive volume). Do not fold case to classify a sibling as cwd.
	const other = await env.canonicalPath(prefix, ctx);
	if (!other.ok) return undefined;
	const cwd = await env.canonicalPath(env.cwd, ctx);
	return cwd.ok && pathBelow(cwd.value, other.value)?.length === 0 ? cwd.value : undefined;
}

/**
 * Prepare a target from the absolute path named by a caller already allowed to write.
 * Check a working-folder path's nearest existing ancestor before creating folders,
 * and refuse final-component symlinks. Explicit paths outside cwd are allowed.
 * This is a best-effort pathname check: the SDK's writeFile has neither no-follow
 * nor exclusive-create options, and directory entries can change between calls.
 */
export async function resolveWriteTarget(
	env: WriteEnv,
	fullPath: string,
	overwrite: boolean | undefined,
	ctx: Context,
	options?: { readonly preview?: boolean; readonly expectedTarget?: string },
): Promise<string> {
	const parent = parentPath(fullPath);
	const basename = lastName(fullPath);
	if (!parent || !basename || basename === "." || basename === "..") throw invalid("args", "Invalid output path.");
	const canonicalCwd = await containingWorkingFolder(env, parent, ctx);
	const requireInside = (path: string) => {
		// Canonical paths have the machine's spelling and can be compared exactly.
		if (canonicalCwd !== undefined && pathBelow(canonicalCwd, path) === undefined)
			throw invalid("args", "Output path escapes the working folder through a symbolic link.");
	};
	const canonicalDir = async (path: string): Promise<string> => {
		const resolved = await env.canonicalPath(path, ctx);
		if (!resolved.ok) throw invalid("args", `Cannot resolve the output folder: ${resolved.error.message}`);
		requireInside(resolved.value);
		const info = await env.fileInfo(resolved.value, ctx);
		if (!info.ok || info.value.kind !== "directory") throw invalid("args", "The output folder is not a directory.");
		return resolved.value;
	};
	const join = async (parts: string[]) => {
		const result = await env.joinPath(parts, ctx);
		if (!result.ok) throw invalid("args", `Invalid output path: ${result.error.message}`);
		return result.value;
	};

	let ancestor = parent;
	const missing: string[] = [];
	for (;;) {
		const info = await env.fileInfo(ancestor, ctx);
		if (info.ok) break;
		if (info.error.code !== "not_found")
			throw invalid("args", `Cannot inspect the output folder: ${info.error.message}`);
		const next = parentPath(ancestor);
		if (!next || next === ancestor) throw invalid("args", "Cannot find an existing output folder.");
		missing.push(lastName(ancestor));
		ancestor = next;
	}
	const existingParent = await canonicalDir(ancestor);
	const canonicalParent = missing.length ? await join([existingParent, ...missing.reverse()]) : existingParent;
	const target = await join([canonicalParent, basename]);
	if (options?.expectedTarget !== undefined && options.expectedTarget !== target)
		throw invalid("args", "The output path changed. Preview it again before writing.");
	if (missing.length > 0) {
		if (options?.preview) return target;
		const made = await env.createDir(canonicalParent, { recursive: true }, ctx);
		if (!made.ok) throw invalid("args", `Cannot create the output folder: ${made.error.message}`);
		if (comparable(await canonicalDir(canonicalParent)) !== comparable(canonicalParent))
			throw invalid("args", "The output folder changed while preparing the write.");
	}
	const info = await env.fileInfo(target, ctx);
	if (!info.ok) {
		if (info.error.code === "not_found") return target;
		throw invalid("args", `Cannot inspect target: ${info.error.message}`);
	}
	const linkError = "The target is a symbolic link, not a regular file; refusing to write through it.";
	if (info.value.kind === "symlink") throw invalid("args", linkError);
	if (info.value.kind !== "file") throw invalid("args", "The target is not a regular file.");
	if (!overwrite) throw invalid("args", "The target already exists. Pass overwrite: true to replace it.");
	const resolved = await env.canonicalPath(target, ctx);
	if (!resolved.ok) throw invalid("args", `Cannot resolve target: ${resolved.error.message}`);
	if (pathBelow(canonicalParent, resolved.value)?.length !== 1 || comparable(resolved.value) !== comparable(target))
		throw invalid("args", linkError);
	return target;
}
