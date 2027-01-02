import type { StewardWireEvent } from "./wire.ts";

// Server-side request proxy core: pure logic shared by the server facet and
// unit tests. Upstream credentials exist only inside the server facet; the
// session worker sends a request (model, context, options) and polls for
// stream events. Nothing in this module ever carries auth material toward
// the worker: options are allowlisted (apiKey/headers/env/callbacks are
// dropped), and the queue only accepts the server projection's events.

export const MAX_CONTEXT_BYTES = 32 * 1024 * 1024;
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BUFFERED_BYTES = 32 * 1024 * 1024;
export const MAX_ACTIVE_REQUESTS = 32;
export const MAX_RETAINED_REQUESTS = 64;
export const MAX_ACTIVE_PER_SESSION = 4;
export const REQUEST_IDLE_TIMEOUT_MS = 10 * 60_000;
export const REQUEST_MAX_MS = 30 * 60_000;
export const DONE_RETENTION_MS = 60_000;
export const POLL_WAIT_MS = 25_000;
export const MAX_POLL_EVENTS = 64;

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function between(value: unknown, min: number, max: number, whole = false): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= min &&
		value <= max &&
		(!whole || Number.isSafeInteger(value))
	);
}

/** Only provider-neutral controls. Account identity, usage metadata, raw
 * sampling parameters, continuation, transport hooks and auth are server-owned. */
export function sanitizeOptions(input: unknown): Record<string, unknown> {
	if (!isPlainRecord(input)) return {};
	const out: Record<string, unknown> = {};
	if (between(input.temperature, 0, 2)) out.temperature = input.temperature;
	if (between(input.maxTokens, 1, 1_000_000, true)) out.maxTokens = input.maxTokens;
	if (input.cacheRetention === "none" || input.cacheRetention === "short" || input.cacheRetention === "long")
		out.cacheRetention = input.cacheRetention;
	if (input.toolChoice === "auto" || input.toolChoice === "none") out.toolChoice = input.toolChoice;
	if (THINKING_LEVELS.some((level) => level === input.reasoning)) out.reasoning = input.reasoning;
	if (isPlainRecord(input.thinkingBudgets)) {
		const budgets: Record<string, number> = {};
		for (const level of ["minimal", "low", "medium", "high"]) {
			const amount = input.thinkingBudgets[level];
			if (between(amount, 0, 1_000_000, true)) budgets[level] = amount;
		}
		if (Object.keys(budgets).length) out.thinkingBudgets = budgets;
	}
	return out;
}

/** Byte size of a JSON value, or -1 when it is not JSON-serializable. */
export function jsonBytes(value: unknown): number {
	try {
		const text = JSON.stringify(value);
		return text === undefined ? -1 : new TextEncoder().encode(text).length;
	} catch {
		return -1;
	}
}

/** Secret strings inside an upstream auth object, for redaction only. */
export function secretsOfAuth(auth: unknown): string[] {
	if (!isPlainRecord(auth)) return [];
	const inner = isPlainRecord(auth.auth) ? auth.auth : {};
	const headers = isPlainRecord(inner.headers) ? Object.values(inner.headers) : [];
	const authTokens = headers.flatMap((header) => {
		if (typeof header !== "string") return [];
		const token = /^\s*(?:Bearer|Basic|Token)\s+(\S+)\s*$/i.exec(header)?.[1];
		return token ? [token] : [];
	});
	const values: unknown[] = [
		inner.apiKey,
		inner.baseUrl,
		...headers,
		...authTokens,
		...(isPlainRecord(auth.env) ? Object.values(auth.env) : []),
	];
	return values.filter((value): value is string => typeof value === "string" && value.length > 0);
}

export type ProxyRequest = {
	readonly id: string;
	readonly meta: string;
	readonly session: string;
	readonly revision: number;
	readonly controller: AbortController;
	events: { event: StewardWireEvent; bytes: number }[];
	/** Reserved slot for one small, locally constructed terminal error. */
	failure?: Extract<StewardWireEvent, { type: "error" }>;
	/** Absolute index of events[0]; drained events are dropped. */
	baseCursor: number;
	bufferedBytes: number;
	done: boolean;
	createdAt: number;
	lastEventAt: number;
	doneAt: number;
	waiters: Set<() => void>;
};

/**
 * Bounded in-memory store of proxied requests. The upstream producer has its
 * own queue, so the pump must abort on overflow rather than pause iteration.
 * Finished requests remain briefly so the worker can drain their tail.
 */
export class ProxyStore {
	readonly #requests = new Map<string, ProxyRequest>();
	readonly #active = new Set<ProxyRequest>();
	readonly #polling = new Set<ProxyRequest>();
	#bufferedBytes = 0;

	get size(): number {
		return this.#requests.size;
	}

	activeFor(session: string): number {
		let count = 0;
		for (const request of this.#active) if (request.session === session) count++;
		return count;
	}

	activeTotal(): number {
		return this.#active.size;
	}

	create(id: string, meta: string, session: string, now = Date.now(), revision = 0): ProxyRequest {
		const request: ProxyRequest = {
			id,
			meta,
			session,
			revision,
			controller: new AbortController(),
			events: [],
			baseCursor: 0,
			bufferedBytes: 0,
			done: false,
			createdAt: now,
			lastEventAt: now,
			doneAt: 0,
			waiters: new Set(),
		};
		this.#requests.set(id, request);
		this.#active.add(request);
		return request;
	}

	/** The request only for its owning steward + session; otherwise undefined. */
	get(id: string, meta: string, session: string): ProxyRequest | undefined {
		const request = this.#requests.get(id);
		return request && request.meta === meta && request.session === session ? request : undefined;
	}

	push(request: ProxyRequest, event: StewardWireEvent): boolean {
		if (request.done || this.#requests.get(request.id) !== request) return false;
		const bytes = jsonBytes(event);
		if (
			bytes < 0 ||
			request.bufferedBytes + bytes > MAX_BUFFERED_BYTES ||
			this.#bufferedBytes + bytes > MAX_TOTAL_BUFFERED_BYTES
		)
			return false;
		request.events.push({ event, bytes });
		request.bufferedBytes += bytes;
		this.#bufferedBytes += bytes;
		request.lastEventAt = Date.now();
		this.#wake(request);
		return true;
	}

	/** Called only with a bounded error constructed by Steward, never provider data. */
	fail(request: ProxyRequest, error: Extract<StewardWireEvent, { type: "error" }>): void {
		if (request.done || this.#requests.get(request.id) !== request) return;
		this.#clearBuffer(request);
		request.failure = error;
		request.controller.abort();
		this.#endDelivery(request);
	}

	/** Called by the pump after its provider and broker cleanup have settled. */
	finish(request: ProxyRequest): void {
		this.#active.delete(request);
		this.#endDelivery(request);
	}

	#endDelivery(request: ProxyRequest): void {
		if (request.done) return;
		request.done = true;
		request.doneAt = Date.now();
		this.#wake(request);
	}

	/** One in-order poll per request, waiting up to `waitMs` for at least one event. */
	async poll(
		request: ProxyRequest,
		cursor: number,
		waitMs = POLL_WAIT_MS,
	): Promise<{ events: StewardWireEvent[]; nextCursor: number; done: boolean }> {
		if (cursor !== request.baseCursor || this.#polling.has(request))
			throw new RangeError("Steward: unexpected stream poll");
		this.#polling.add(request);
		try {
			return await this.#poll(request, cursor, waitMs);
		} finally {
			this.#polling.delete(request);
		}
	}

	async #poll(request: ProxyRequest, cursor: number, waitMs: number) {
		const deadline = Date.now() + waitMs;
		while (request.baseCursor + request.events.length <= cursor && !request.done) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					request.waiters.delete(wake);
					resolve();
				}, remaining);
				const wake = () => {
					clearTimeout(timer);
					resolve();
				};
				request.waiters.add(wake);
			});
		}
		if (request.failure !== undefined) {
			const failure = request.failure;
			delete request.failure;
			++request.baseCursor;
			return { events: [failure], nextCursor: request.baseCursor, done: true };
		}
		const queued = request.events.splice(0, MAX_POLL_EVENTS);
		const drained = queued.reduce((sum, item) => sum + item.bytes, 0);
		request.baseCursor += queued.length;
		request.bufferedBytes -= drained;
		this.#bufferedBytes -= drained;
		return {
			events: queued.map(({ event }) => event),
			nextCursor: request.baseCursor,
			done: request.done && request.events.length === 0,
		};
	}

	drop(request: ProxyRequest): void {
		if (this.#requests.get(request.id) !== request) return;
		this.#requests.delete(request.id);
		this.#clearBuffer(request);
		delete request.failure;
		request.controller.abort();
		this.#endDelivery(request);
	}

	close(): void {
		for (const request of this.#requests.values()) this.drop(request);
	}

	#clearBuffer(request: ProxyRequest): void {
		this.#bufferedBytes -= request.bufferedBytes;
		request.bufferedBytes = 0;
		request.events.length = 0;
	}

	/** Aborts and forgets expired/idle/overlong requests; returns their ids. */
	sweep(now = Date.now()): string[] {
		const dropped: string[] = [];
		for (const request of this.#requests.values()) {
			const expired = request.done && now - request.doneAt > DONE_RETENTION_MS;
			const idle = !request.done && now - request.lastEventAt > REQUEST_IDLE_TIMEOUT_MS;
			const overlong = !request.done && now - request.createdAt > REQUEST_MAX_MS;
			if (!expired && !idle && !overlong) continue;
			this.drop(request);
			dropped.push(request.id);
		}
		return dropped;
	}

	#wake(request: ProxyRequest): void {
		const waiters = [...request.waiters];
		request.waiters.clear();
		for (const wake of waiters) wake();
	}
}
