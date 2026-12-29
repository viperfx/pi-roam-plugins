import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

export const MINUTE = 60_000;
export const FRESH = 5 * MINUTE;
export const randomId = () => randomBytes(32).toString("base64url");
export const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{43}$/.test(id);
export const validCode = (code: unknown): code is string => typeof code === "string" && /^[0-9]{6}$/.test(code);

export function accountLabel(value: string): string | undefined {
	const clean = value.trim().toLowerCase();
	return /^[a-z0-9][a-z0-9._+@-]{0,63}$/.test(clean) ? clean : undefined;
}

export type Site = { origin: string; rpId: string | null };
export type Config = {
	site(origin: string): Site | undefined;
	admittedRpIds(): ReadonlySet<string>;
	singleOwner: boolean;
	legacyRpId: string | null;
};

function originOf(input: string): URL | undefined {
	try {
		const url = new URL(input);
		if (url.origin === input && !url.username && !url.password) return url;
	} catch {
		/* Invalid origins are not admitted. */
	}
}

function rpOf(url: URL): string | null {
	return isIP(url.hostname.replace(/^\[|\]$/g, "")) ? null : url.hostname;
}

/** Resolve against the live Pi HTTP host registry, never even a previously trusted request header alone. */
export function readConfig(env: NodeJS.ProcessEnv, registered: () => ReadonlySet<string> = () => new Set()): Config {
	const old = originOf(env.PI_TURNSTILE_ORIGIN ?? "");
	const legacyRpId = old?.protocol === "https:" ? rpOf(old) : null;
	return {
		site(input) {
			const url = originOf(input);
			if (!url) return;
			if (url.protocol === "https:" && registered().has(url.host)) return { origin: url.origin, rpId: rpOf(url) };
		},
		admittedRpIds() {
			const ids = new Set<string>();
			for (const host of registered()) {
				const url = originOf(`https://${host}`);
				const rpId = url && rpOf(url);
				if (rpId) ids.add(rpId);
			}
			return ids;
		},
		singleOwner: env.PI_TURNSTILE_SINGLE_OWNER === "1",
		legacyRpId,
	};
}

export class Expiring<T> {
	#entries = new Map<string, { value: T; expiresAt: number }>();
	readonly capacity: number;
	constructor(capacity: number) {
		this.capacity = capacity;
	}
	put(value: T, ttl: number, now = Date.now()): { id: string; expiresAt: number } | undefined {
		this.clean(now);
		if (this.#entries.size >= this.capacity) return;
		const id = randomId(),
			expiresAt = now + ttl;
		this.#entries.set(id, { value, expiresAt });
		return { id, expiresAt };
	}
	get(id: string, matches: (value: T) => boolean, consume = false, now = Date.now()): T | undefined {
		const entry = this.#entries.get(id);
		if (!entry) return;
		if (entry.expiresAt <= now) {
			this.#entries.delete(id);
			return;
		}
		if (!matches(entry.value)) return;
		if (consume) this.#entries.delete(id);
		return entry.value;
	}
	clear() {
		this.#entries.clear();
	}
	deleteWhere(matches: (value: T) => boolean) {
		for (const [id, { value }] of this.#entries) if (matches(value)) this.#entries.delete(id);
	}
	private clean(now: number) {
		for (const [id, e] of this.#entries) if (e.expiresAt <= now) this.#entries.delete(id);
	}
}

export class Budget {
	#counts = new Map<string, { until: number; count: number }>();
	take(keys: readonly (readonly [string, number])[], window = MINUTE, now = Date.now()): boolean {
		for (const [key, x] of this.#counts) if (x.until <= now) this.#counts.delete(key);
		if (this.#counts.size >= 4096) return false;
		for (const [key, n] of keys) if ((this.#counts.get(key)?.count ?? 0) >= n) return false;
		for (const [key] of keys) {
			const current = this.#counts.get(key);
			if (current) current.count++;
			else this.#counts.set(key, { until: now + window, count: 1 });
		}
		return true;
	}
}

// Pi runs the provider in one server process. A bounded queue serialises durable credential and sign-in changes.
export class Serial {
	#tail: Promise<unknown> = Promise.resolve();
	#pending = 0;
	run<T>(operation: () => Promise<T>): Promise<T> {
		if (this.#pending >= 64) return Promise.reject(new Error("Turnstile is busy"));
		this.#pending++;
		const result = this.#tail.then(operation);
		this.#tail = result
			.catch(() => undefined)
			.finally(() => {
				this.#pending--;
			});
		return result;
	}
}
