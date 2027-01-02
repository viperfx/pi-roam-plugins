// Agent access and agent operations for this Pi's managed daemon, persisted under Pi's data
// directory so a restart neither forgets a grant nor loses an approval in flight.
//
// Every write is prepared on a copy and published to memory only after it reached disk.
// A missing file is an empty store; an unreadable one refuses to act rather than start over.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type Scope = "inspect" | "operate";
export type Grant = {
	readonly session: string;
	readonly scope: Scope;
	readonly granted: number;
	readonly until: number;
	/** A new generation per grant. Operations bound to an older one never run. */
	readonly generation: string;
};
export type OperationStatus = "awaiting approval" | "applying" | "applied" | "refused" | "stale" | "failed";
export type StoredOperation = {
	readonly id: string;
	readonly session: string;
	readonly kind: "access" | "change" | "daemon" | "restore";
	/** The reviewed action, as the executor needs it. Never shown to other sessions. */
	readonly payload: unknown;
	readonly fingerprint: string;
	readonly summary: string;
	readonly created: number;
	readonly expires: number;
	/** The grant generation the proposal was made under; absent for access requests. */
	readonly generation?: string;
	request?: string;
	status: OperationStatus;
	detail?: string;
	settled?: number;
};
type File = { version: 2; grants: Grant[]; operations: StoredOperation[] };

const KEEP_SETTLED_MS = 24 * 60 * 60_000;
const MAX_SETTLED = 256;
const OPEN: readonly OperationStatus[] = ["awaiting approval", "applying"];

export class StoreUnreadable extends Error {
	constructor() {
		super("Syncthing agent access records are unreadable. Check the plugin's data directory; nothing was changed.");
	}
}

function empty(): File {
	return { version: 2, grants: [], operations: [] };
}

export class AgentStore {
	private readonly file: string;
	private data: File | undefined;
	private tail: Promise<unknown> = Promise.resolve();
	constructor(dataDir: string) {
		this.file = join(dataDir, "rcarmo.syncthing-agents.json");
	}
	private async load(): Promise<File> {
		if (this.data) return this.data;
		let text: string;
		try {
			text = await readFile(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.data = empty();
				return this.data;
			}
			throw new StoreUnreadable();
		}
		let parsed: Partial<File> & { version?: number };
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new StoreUnreadable();
		}
		if (!Array.isArray(parsed?.grants) || !Array.isArray(parsed.operations)) throw new StoreUnreadable();
		// Version 1 grants had no generation: give each one, so pending operations stay bound.
		this.data = {
			version: 2,
			grants: parsed.grants.map((g) => ({ ...g, generation: g.generation ?? randomUUID() })),
			operations: parsed.operations,
		};
		return this.data;
	}
	private prune(data: File, now: number): File {
		const open = data.operations.filter((o) => OPEN.includes(o.status));
		const settled = data.operations
			.filter((o) => !OPEN.includes(o.status) && (o.settled ?? o.created) + KEEP_SETTLED_MS > now)
			.slice(-MAX_SETTLED);
		const keep = new Set([...open, ...settled]);
		return {
			version: 2,
			grants: data.grants.filter((g) => g.until > now),
			operations: data.operations.filter((o) => keep.has(o)),
		};
	}
	/** Serialise every read and write; publish a change only once it is on disk. */
	private locked<T>(fn: (data: File) => Promise<{ next?: File; value: T }> | { next?: File; value: T }): Promise<T> {
		const result = this.tail.then(async () => {
			const current = await this.load();
			const copy: File = structuredClone(current);
			const { next, value } = await fn(copy);
			if (next) {
				const pruned = this.prune(next, Date.now());
				await mkdir(dirname(this.file), { recursive: true });
				const temp = `${this.file}.${randomUUID()}`;
				try {
					await writeFile(temp, JSON.stringify(pruned), { mode: 0o600 });
					await rename(temp, this.file);
				} catch (error) {
					await rm(temp, { force: true }).catch(() => undefined);
					throw error;
				}
				this.data = pruned;
			}
			return value;
		});
		this.tail = result.catch(() => undefined);
		return result;
	}
	grant(session: string, now = Date.now()): Promise<Grant | undefined> {
		return this.locked((d) => ({ value: d.grants.find((g) => g.session === session && g.until > now) }));
	}
	grants(): Promise<Grant[]> {
		const now = Date.now();
		return this.locked((d) => ({ value: d.grants.filter((g) => g.until > now) }));
	}
	/** Replace a session's grant with a new generation. Its older operations can no longer run. */
	setGrant(grant: Omit<Grant, "generation">): Promise<Grant> {
		return this.locked((d) => {
			const next: Grant = { ...grant, generation: randomUUID() };
			d.grants = [...d.grants.filter((g) => g.session !== grant.session), next];
			return { next: d, value: next };
		});
	}
	/** End a session's access and refuse every change it still has awaiting approval. */
	revoke(session: string): Promise<boolean> {
		return this.locked((d) => {
			const before = d.grants.length;
			d.grants = d.grants.filter((g) => g.session !== session);
			let changed = d.grants.length !== before;
			for (const op of d.operations)
				if (op.session === session && op.kind !== "access" && op.status === "awaiting approval") {
					op.status = "refused";
					op.detail = "The owner revoked this session’s Syncthing access.";
					op.settled = Date.now();
					changed = true;
				}
			return changed ? { next: d, value: before !== d.grants.length } : { value: false };
		});
	}
	add(operation: Omit<StoredOperation, "id" | "status" | "created">): Promise<StoredOperation> {
		return this.locked((d) => {
			const open = d.operations.filter((o) => o.status === "awaiting approval");
			if (open.length >= 32)
				throw new Error("Too many Syncthing changes await approval. Retry after the owner answers.");
			if (open.filter((o) => o.session === operation.session).length >= 8)
				throw new Error("This session already has several Syncthing changes awaiting approval.");
			const stored: StoredOperation = {
				...operation,
				id: randomUUID(),
				status: "awaiting approval",
				created: Date.now(),
			};
			d.operations.push(stored);
			return { next: d, value: { ...stored } };
		});
	}
	/** Record a change an agent made directly, so the owner sees it among agent changes. */
	record(
		operation: Pick<StoredOperation, "session" | "kind" | "summary"> & {
			readonly status?: "applied" | "failed";
			readonly detail?: string;
		},
	): Promise<void> {
		return this.locked((d) => {
			const now = Date.now();
			const {
				status = "applied",
				detail = "Applied directly under the session’s operate access.",
				...rest
			} = operation;
			d.operations.push({
				...rest,
				payload: null,
				fingerprint: "",
				id: randomUUID(),
				status,
				detail,
				created: now,
				expires: now,
				settled: now,
			});
			return { next: d, value: undefined };
		});
	}
	operation(id: string): Promise<StoredOperation | undefined> {
		return this.locked((d) => ({ value: d.operations.find((o) => o.id === id) }));
	}
	recent(): Promise<StoredOperation[]> {
		return this.locked((d) => ({ value: d.operations.slice(-50).reverse() }));
	}
	pending(): Promise<StoredOperation[]> {
		return this.locked((d) => ({ value: d.operations.filter((o) => o.status === "awaiting approval") }));
	}
	/**
	 * After a restart, an operation found `applying` may or may not have run. Mark it failed
	 * with that uncertainty rather than run it again.
	 */
	interrupted(): Promise<number> {
		return this.locked((d) => {
			let count = 0;
			for (const op of d.operations)
				if (op.status === "applying") {
					op.status = "failed";
					op.detail = "Interrupted while applying. Inspect the current state before proposing it again.";
					op.settled = Date.now();
					count++;
				}
			return count ? { next: d, value: count } : { value: 0 };
		});
	}
	/** Move an operation from one state to another once. Answers false if it already moved. */
	transition(
		id: string,
		from: OperationStatus,
		to: OperationStatus,
		extra: { request?: string; detail?: string } = {},
	): Promise<boolean> {
		return this.locked((d) => {
			const found = d.operations.find((o) => o.id === id);
			if (!found || found.status !== from) return { value: false };
			found.status = to;
			if (extra.request) found.request = extra.request;
			if (extra.detail) found.detail = extra.detail;
			if (!OPEN.includes(to)) found.settled = Date.now();
			return { next: d, value: true };
		});
	}
	setRequest(id: string, request: string): Promise<void> {
		return this.locked((d) => {
			const found = d.operations.find((o) => o.id === id);
			if (!found || found.request) return { value: undefined };
			found.request = request;
			return { next: d, value: undefined };
		});
	}
}
