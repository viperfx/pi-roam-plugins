// Files under an archive belong to the server operator. Agent paths only select from staged mail.
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Resolve a path within an already trusted root without following any staged symlinks. */
export function confinedPath(root: string, candidate: string, allowMissing = false): string {
	const path = resolve(root, candidate);
	const rel = relative(root, path);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error("Path must stay inside the CRM archive's configured folder");
	}
	let current = root;
	for (const part of ["", ...rel.split(sep).filter(Boolean)]) {
		current = join(current, part);
		const entry = lstatSync(current, { throwIfNoEntry: false });
		if (!entry && !allowMissing) throw new Error("CRM staged file or directory was not found");
		if (entry?.isSymbolicLink() || (entry && !entry.isDirectory() && !entry.isFile())) {
			throw new Error("CRM staged paths must contain only regular files and directories");
		}
	}
	return path;
}

export function archiveDirectory(dataDir: string, archive: string): string {
	const root = join(dataDir, "crm");
	const path = confinedPath(root, archive, true);
	if (path === root || relative(root, path) !== archive) throw new Error("Invalid CRM archive ID");
	mkdirSync(path, { mode: 0o700, recursive: true });
	return path;
}

/** Walk in stable order; Apple Mail exports a file named `mbox` inside a bundle. */
export function stagedFiles(root: string, target = ".", signal?: AbortSignal): string[] {
	if (isAbsolute(target)) throw new Error("Mail import paths must be relative to the archive's imports folder");
	const start = confinedPath(root, target);
	const files: string[] = [];
	const mail = /(?:^mbox$|\.(?:eml|mbox)$)/i;
	const pending = [start];
	while (pending.length) {
		signal?.throwIfAborted();
		const path = pending.pop()!;
		const entry = lstatSync(path);
		if (entry.isDirectory()) {
			for (const child of readdirSync(path, { withFileTypes: true })) {
				if (child.isDirectory() || (child.isFile() && mail.test(child.name))) {
					pending.push(join(path, child.name));
				}
			}
		} else if (entry.isFile() && mail.test(basename(path))) files.push(path);
	}
	if (!files.length) throw new Error("No .eml or mbox files found in the staged folder");
	return files.sort();
}

/** Keep syscall, SQLite and parser diagnostics out of tool results. */
export function archiveErrorText(error: unknown): string {
	if (!(error instanceof Error)) return "CRM operation failed";
	const { code, path, syscall } = error as NodeJS.ErrnoException;
	if (code?.startsWith("ERR_SQLITE")) return "CRM could not access its database. Ask the server operator to check it.";
	if (path !== undefined || syscall !== undefined) {
		return "CRM could not access a staged file or private storage. Ask the server operator to check it.";
	}
	if (error instanceof SyntaxError)
		return "CRM could not read the staged data. Ask the server operator to check its format.";
	return error.message;
}
