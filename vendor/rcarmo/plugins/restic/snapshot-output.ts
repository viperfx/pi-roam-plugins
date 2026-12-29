import { posix } from "node:path";
import type { SnapshotDiff, SnapshotEntry, SnapshotListing } from "./contract.ts";
import { MAX_SNAPSHOT_ROWS, validateSnapshotPath } from "./validate.ts";

const MAX_BYTES = 256 * 1024;

/** Retain only a bounded prefix. Do not retain or decode the remaining stdout or stderr. */
export class SnapshotOutput {
	#text = "";
	#bytes = 0;
	#overflow = false;

	add(text: string) {
		if (this.#overflow) return;
		const chunk = text.slice(0, MAX_BYTES - this.#bytes);
		const bytes = Buffer.byteLength(chunk);
		if (bytes > MAX_BYTES - this.#bytes || chunk.length !== text.length) {
			// Only include complete lines. Bound even if the SDK supplies one very large chunk.
			const prefix = Buffer.from(chunk).subarray(0, MAX_BYTES - this.#bytes);
			this.#text += prefix.toString("utf8");
			this.#text = this.#text.slice(0, this.#text.lastIndexOf("\n") + 1);
			this.#overflow = true;
			return;
		}
		this.#text += text;
		this.#bytes += bytes;
	}

	*#records() {
		for (const line of this.#text.split("\n")) {
			if (!line.trim()) continue;
			const value: unknown = JSON.parse(line);
			if (typeof value !== "object" || !value || Array.isArray(value)) throw new Error("Invalid snapshot reply");
			yield value as Record<string, unknown>;
		}
	}

	listing(snapshot: string, secrets: readonly string[], directory?: string): SnapshotListing {
		const rows = new Map<string, SnapshotEntry>();
		let partial = this.#overflow;
		let header = false;
		let foundDirectory = directory === "/" || directory === undefined;
		for (const data of this.#records()) {
			if (!header) {
				if (data.message_type !== "snapshot" || data.id !== snapshot) throw new Error("Invalid snapshot header");
				header = true;
				continue;
			}
			if (data.message_type !== "node" || typeof data.type !== "string") throw new Error("Invalid snapshot entry");
			const path = availablePath(data.path, secrets);
			if (!path) {
				partial = true;
				continue;
			}
			if (path === directory) {
				foundDirectory = data.type === "dir";
				continue;
			}
			if (directory !== undefined && posix.dirname(path) !== directory) throw new Error("Invalid directory listing");
			if (rows.has(path)) throw new Error("Duplicate snapshot entry");
			if (rows.size >= MAX_SNAPSHOT_ROWS) {
				partial = true;
				continue;
			}
			const kind =
				data.type === "dir" ? "directory" : data.type === "file" || data.type === "symlink" ? data.type : "other";
			const size =
				kind === "file" && typeof data.size === "number" && Number.isSafeInteger(data.size) && data.size >= 0
					? data.size
					: null;
			rows.set(path, { path, kind, size });
		}
		if (!header || !foundDirectory) throw new Error("Directory could not be verified");
		return { entries: [...rows.values()], partial };
	}

	diff(before: string, after: string, secrets: readonly string[]): SnapshotDiff {
		const changes: SnapshotDiff["changes"] = [];
		let footer = false;
		let partial = this.#overflow;
		for (const data of this.#records()) {
			if (footer) throw new Error("Extra diff output");
			if (data.message_type === "statistics") {
				if (data.source_snapshot !== before || data.target_snapshot !== after) throw new Error("Invalid diff IDs");
				footer = true;
				continue;
			}
			if (
				data.message_type !== "change" ||
				typeof data.modifier !== "string" ||
				!/^[+\-UMT?]{1,6}$/.test(data.modifier)
			)
				throw new Error("Invalid diff entry");
			const path = availablePath(data.path, secrets);
			if (!path || containsSecret(data.modifier, secrets) || changes.length >= MAX_SNAPSHOT_ROWS) partial = true;
			else changes.push({ path, modifier: data.modifier });
		}
		if (!footer && !this.#overflow) throw new Error("Missing diff statistics");
		return { changes, partial };
	}
}

const containsSecret = (value: string, secrets: readonly string[]) =>
	secrets.some((secret) => secret && value.includes(secret));

function availablePath(value: unknown, secrets: readonly string[]): string | undefined {
	if (typeof value !== "string" || value.length > 4096 || containsSecret(value, secrets)) return;
	try {
		return validateSnapshotPath(value);
	} catch {
		return;
	}
}
