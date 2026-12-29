type Entry<T> = {
	readonly controller: AbortController;
	promise: Promise<T>;
	users: number;
	ready?: { value: T; expires: number };
};

export type PaneRead<T> = {
	readonly promise: Promise<T>;
	readonly cached?: { value: T };
	/** Release when this consumer changes query or unmounts. */
	release(): void;
};

/** Page-local query cache. Use an admitted client reference as the weak scope key. */
export class PaneReadCache<T> {
	readonly #scopes = new WeakMap<object, Map<string, Entry<T>>>();
	readonly #capacity: number;
	constructor(capacity: number) {
		this.#capacity = capacity;
	}

	forget(scope: object): void {
		const entries = this.#scopes.get(scope);
		this.#scopes.delete(scope);
		for (const entry of entries?.values() ?? []) if (!entry.ready) entry.controller.abort();
	}

	async consume(
		scope: object,
		key: string,
		load: (signal: AbortSignal) => Promise<T>,
		options: { expiresAt: (finishedAt: number, value: T) => number; force?: boolean },
		signal?: AbortSignal,
	): Promise<T> {
		signal?.throwIfAborted();
		const request = this.read(scope, key, load, options);
		let aborted: (() => void) | undefined;
		try {
			return await (signal
				? Promise.race([
						request.promise,
						new Promise<never>((_, reject) => {
							aborted = () => reject(signal.reason);
							signal.addEventListener("abort", aborted, { once: true });
						}),
					])
				: request.promise);
		} finally {
			if (aborted) signal?.removeEventListener("abort", aborted);
			request.release();
		}
	}

	read(
		scope: object,
		key: string,
		load: (signal: AbortSignal) => Promise<T>,
		{ expiresAt, force = false }: { expiresAt: (finishedAt: number, value: T) => number; force?: boolean },
	): PaneRead<T> {
		let found = this.#scopes.get(scope);
		if (found === undefined) {
			found = new Map();
			this.#scopes.set(scope, found);
		}
		const entries = found;
		let entry = entries.get(key);
		if (entry?.controller.signal.aborted || (entry?.ready && (force || entry.ready.expires <= Date.now()))) {
			entries.delete(key);
			entry = undefined;
		}
		if (!entry) {
			const controller = new AbortController();
			const current: Entry<T> = {
				controller,
				users: 0,
				promise: Promise.resolve().then(() => {
					controller.signal.throwIfAborted();
					return load(controller.signal);
				}),
			};
			entry = current;
			entries.set(key, current);
			current.promise = current.promise.then(
				(value) => {
					controller.signal.throwIfAborted();
					const now = Date.now();
					const expires = expiresAt(now, value);
					current.ready = { value, expires };
					if (expires <= now && entries.get(key) === current) entries.delete(key);
					// Pending work is retained until its last reader leaves. Bound only saved results.
					let saved = 0;
					for (const row of entries.values()) if (row.ready) saved += 1;
					for (const [old, row] of entries) {
						if (saved <= this.#capacity) break;
						if (row.ready) {
							entries.delete(old);
							saved -= 1;
						}
					}
					return value;
				},
				(error: unknown) => {
					if (entries.get(key) === current) entries.delete(key);
					throw error;
				},
			);
		} else {
			entries.delete(key);
			entries.set(key, entry);
		}
		const current = entry;
		current.users++;
		let released = false;
		return {
			promise: current.promise,
			...(current.ready ? { cached: current.ready } : {}),
			release() {
				if (released) return;
				released = true;
				if (--current.users !== 0 || current.ready) return;
				// A same-tick remount can still join the read (including React's mount replay).
				queueMicrotask(() => {
					if (current.users > 0 || current.ready) return;
					if (entries.get(key) === current) entries.delete(key);
					current.controller.abort();
				});
			},
		};
	}
}

/** The server remains the only place that keeps a completed result. */
export const pendingOnly = { expiresAt: (at: number) => at };
