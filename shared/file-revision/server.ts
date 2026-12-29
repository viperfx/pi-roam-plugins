import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context, invalid } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";

export type RevisionReaderEnv = Pick<ExecutionEnv, "openBinaryReader">;
export type GuardedRevisionEnv = Pick<ExecutionEnv, "id" | "openBinaryReader">;

export interface FileByteSnapshot {
	readonly bytes: Uint8Array;
	readonly size: number;
	readonly mtimeMs: number;
	readonly revision: string;
}

export interface FileTextSnapshot extends FileByteSnapshot {
	readonly content: string;
}

export type GuardedWriteResult<T> =
	| {
			readonly ok: true;
			readonly value: T;
			readonly previous: FileByteSnapshot;
	  }
	| {
			readonly ok: false;
			readonly reason: "busy";
	  }
	| {
			readonly ok: false;
			readonly reason: "missing";
	  }
	| {
			readonly ok: false;
			readonly reason: "stale";
			readonly current: FileByteSnapshot;
	  };

export interface FileRevisionGuard {
	isSaving(envId: string, canonicalPath: string): boolean;
	checkAndWrite<T>(options: {
		readonly env: GuardedRevisionEnv;
		readonly path: string;
		readonly expectedRevision: string;
		readonly maxBytes: number;
		readonly ctx: Context;
		readonly write: (current: FileByteSnapshot) => Promise<T>;
	}): Promise<GuardedWriteResult<T>>;
}

const READ_CHUNK_BYTES = 256 * 1024;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function assertByteLimit(maxBytes: number): void {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		throw invalid("args", "Invalid byte limit.");
	}
}

/**
 * Compute a SHA-256 revision token tied to both the resolved file path and its raw bytes.
 */
export function fileRevision(path: string, bytes: Uint8Array): string {
	return createHash("sha256").update(path).update("\0").update(bytes).digest("hex");
}

/**
 * Decode raw bytes strictly as UTF-8 text without stripping a leading BOM (`ignoreBOM: true`)
 * or altering line endings. Rejects NUL bytes, invalid UTF-8 sequences and inputs past `maxBytes`.
 */
export function decodeStrictUtf8(bytes: Uint8Array, maxBytes: number): string {
	assertByteLimit(maxBytes);
	if (bytes.byteLength > maxBytes) {
		throw invalid("args", `File exceeds the ${maxBytes}-byte size limit.`);
	}
	if (bytes.includes(0)) {
		throw invalid("args", "Binary file cannot be opened as UTF-8 text.");
	}
	try {
		return STRICT_UTF8_DECODER.decode(bytes);
	} catch {
		throw invalid("args", "File is not valid UTF-8 text.");
	}
}

/**
 * Read a bounded regular file without following a final symbolic link (`noFollow: true`).
 * Returns `undefined` when the target does not exist (`not_found`), always closes the reader,
 * and rejects files that exceed `maxBytes` or change size/mtime during the read.
 */
export async function readRevisionBytes(
	env: RevisionReaderEnv,
	path: string,
	maxBytes: number,
	ctx: Context,
): Promise<FileByteSnapshot | undefined> {
	assertByteLimit(maxBytes);
	const opened = await env.openBinaryReader(path, { noFollow: true }, ctx);
	if (!opened.ok) {
		if (opened.error.code === "not_found") return undefined;
		throw invalid("args", `Cannot open "${path}": ${opened.error.message}`);
	}
	const reader = opened.value;
	try {
		const before = await reader.info(ctx);
		if (!before.ok) {
			throw invalid("args", `Cannot stat "${path}": ${before.error.message}`);
		}
		if (before.value.kind !== "file") {
			throw invalid("args", `"${path}" is not a regular file.`);
		}
		if (before.value.size > maxBytes) {
			throw invalid("args", `File exceeds the ${maxBytes}-byte size limit.`);
		}

		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const remaining = maxBytes + 1 - total;
			const want = Math.min(READ_CHUNK_BYTES, Math.max(1, remaining));
			const part = await reader.read(total, want, ctx);
			if (!part.ok) {
				throw invalid("args", `Cannot read "${path}": ${part.error.message}`);
			}
			if (part.value.byteLength === 0) break;
			total += part.value.byteLength;
			if (total > maxBytes) {
				throw invalid("args", `File exceeds the ${maxBytes}-byte size limit.`);
			}
			chunks.push(part.value);
		}

		const after = await reader.info(ctx);
		if (!after.ok) {
			throw invalid("args", `Cannot stat "${path}": ${after.error.message}`);
		}
		if (
			total !== before.value.size ||
			after.value.size !== before.value.size ||
			after.value.mtimeMs !== before.value.mtimeMs
		) {
			throw invalid("args", "File changed while it was read. Try again.");
		}

		let bytes: Uint8Array;
		if (chunks.length === 0) {
			bytes = new Uint8Array(0);
		} else if (chunks.length === 1) {
			bytes = chunks[0]!;
		} else {
			bytes = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				bytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
		}

		return {
			bytes,
			size: total,
			mtimeMs: after.value.mtimeMs,
			revision: fileRevision(path, bytes),
		};
	} finally {
		await reader.close(BACKGROUND_CONTEXT).catch(() => {});
	}
}

/**
 * Read a bounded regular file as strict UTF-8 text while preserving its BOM, exact line endings,
 * raw bytes and path-bound SHA-256 revision.
 */
export async function readRevisionText(
	env: RevisionReaderEnv,
	path: string,
	maxBytes: number,
	ctx: Context,
): Promise<FileTextSnapshot | undefined> {
	const snapshot = await readRevisionBytes(env, path, maxBytes, ctx);
	if (!snapshot) return undefined;
	return {
		...snapshot,
		content: decodeStrictUtf8(snapshot.bytes, maxBytes),
	};
}

function targetKey(envId: string, canonicalPath: string): string {
	return `${envId}\0${canonicalPath}`;
}

/**
 * Create a service-scoped save guard keyed by `${env.id}\0${canonicalPath}`.
 * Serialises concurrent save attempts within the service, re-reads the existing regular file
 * with `noFollow: true` before invoking `write`, and refuses missing or stale targets without
 * creating files or parent folders.
 */
export function createFileRevisionGuard(): FileRevisionGuard {
	const saving = new Set<string>();
	return {
		isSaving(envId, canonicalPath) {
			return saving.has(targetKey(envId, canonicalPath));
		},
		async checkAndWrite({ env, path, expectedRevision, maxBytes, ctx, write }) {
			const key = targetKey(env.id, path);
			if (saving.has(key)) {
				return { ok: false, reason: "busy" };
			}
			saving.add(key);
			try {
				const current = await readRevisionBytes(env, path, maxBytes, ctx);
				if (!current) {
					return { ok: false, reason: "missing" };
				}
				if (current.revision !== expectedRevision) {
					return { ok: false, reason: "stale", current };
				}
				const value = await write(current);
				return { ok: true, value, previous: current };
			} finally {
				saving.delete(key);
			}
		},
	};
}
