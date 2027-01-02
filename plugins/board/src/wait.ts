// The synchronous delegate-and-wait primitive, pure and injectable so it unit-tests without a server, SQLite, a live
// session, or real timers. The native board is normally ASYNCHRONOUS: `delegate` wakes a bot and the result returns
// LATER through the `/result` route (an in-session `SessionControl.send`). That composes badly inside a Kurowire grid,
// where an agent that delegates must END ITS TURN to wait — but Kurowire reads a turn-end as the task's ANSWER, so it
// delivers a premature "delegated, running" answer up the chain and strands the real one. Grid agents cannot poll or
// sleep (no timers in the Code Mode sandbox), so the waiting has to happen server-side, here.
//
// `delegate_and_wait` reuses the whole async delegate path (same task row, nonce, channel, wake), then BLOCKS on a
// waiter keyed by the task id — a promise the result route resolves the instant it records that task's outcome — raced
// against a timeout. On timeout it closes the task out through the watchdog's `recordTimeout` path (so it is consistent
// with the async watchdog) and returns `timeout`. A late result after a timeout is still accepted (the nonce is never
// consumed by a timeout); for an inline-wait task it is recorded (and saved as a doc) but NOT pushed back into the
// session, since the synchronous caller has already returned and a grid agent must not be re-woken.
//
// Everything decisional is pure: the `WaiterRegistry` (in-process promises), the timeout clamp, and the result mapping.
// The server facet is a thin layer wiring the registry to the result route and a real timer.

import {
	DEFAULT_WAIT_TIMEOUT_MINUTES,
	type DelegateWaitResult,
	MAX_WAIT_TIMEOUT_MINUTES,
	MIN_WAIT_TIMEOUT_MINUTES,
} from "../contract.ts";
import type { TerminalOutcome } from "../store.ts";

/**
 * A registry of in-flight waiters keyed by task id. A waiter is a promise that resolves the instant the task reaches a
 * terminal outcome (its result delivered, or it timed out). `register` hands back the promise plus a `dispose` that
 * removes this waiter (used when the caller gives up on a timeout, so a later `resolve` for that id is a no-op). More
 * than one waiter for the same id is supported (all resolve); `resolve` for an id with no waiters is a harmless no-op.
 */
export class WaiterRegistry {
	readonly #waiters = new Map<string, Set<(outcome: TerminalOutcome) => void>>();

	/** Registers a waiter for `taskId`. Returns its promise and a `dispose` that removes just this waiter. */
	register(taskId: string): { readonly promise: Promise<TerminalOutcome>; readonly dispose: () => void } {
		let settle!: (outcome: TerminalOutcome) => void;
		const promise = new Promise<TerminalOutcome>((resolve) => {
			settle = resolve;
		});
		const set = this.#waiters.get(taskId) ?? new Set();
		set.add(settle);
		this.#waiters.set(taskId, set);
		const dispose = () => {
			const current = this.#waiters.get(taskId);
			if (!current) return;
			current.delete(settle);
			if (current.size === 0) this.#waiters.delete(taskId);
		};
		return { promise, dispose };
	}

	/** Resolves (and clears) every waiter registered for `taskId` with `outcome`. A no-op when none are registered. */
	resolve(taskId: string, outcome: TerminalOutcome): void {
		const set = this.#waiters.get(taskId);
		if (!set) return;
		this.#waiters.delete(taskId);
		for (const settle of set) settle(outcome);
	}

	/** Whether any waiter is registered for `taskId` (the result route uses it to suppress the async in-session send). */
	has(taskId: string): boolean {
		return this.#waiters.has(taskId);
	}
}

/**
 * The wait timeout in ms from an optional requested minutes and the configured watchdog minutes. A missing request
 * falls back to the default; the value is clamped to `[MIN, MAX]` so a blocking call never waits an unbounded time.
 * It stays INDEPENDENT of the watchdog (which may be `0` = disabled): when the watchdog is enabled and shorter, it
 * simply closes the task first and resolves the waiter as a timeout; when it is off or longer, this timer fires.
 */
export function resolveWaitTimeoutMs(requestedMinutes: number | undefined, _watchdogMinutes: number): number {
	const minutes =
		typeof requestedMinutes === "number" && Number.isFinite(requestedMinutes)
			? requestedMinutes
			: DEFAULT_WAIT_TIMEOUT_MINUTES;
	const clamped = Math.min(MAX_WAIT_TIMEOUT_MINUTES, Math.max(MIN_WAIT_TIMEOUT_MINUTES, Math.floor(minutes)));
	return clamped * 60_000;
}

/** Maps a terminal outcome to the tool's inline result: `completed` carries `result`, `failed`/`timeout` carry `error`. */
export function buildWaitResult(taskId: string, outcome: TerminalOutcome): DelegateWaitResult {
	if (outcome.state === "completed") return { taskId, state: "completed", result: outcome.text };
	return { taskId, state: outcome.state, error: outcome.text };
}

/** The refusal result for an unknown bot (no task was created): empty state, the error, and the known bot slugs. */
export function buildRefusalResult(
	taskId: string,
	error: string,
	knownBots: readonly string[] | undefined,
): DelegateWaitResult {
	return { taskId, state: "", error, ...(knownBots !== undefined ? { knownBots: [...knownBots] } : {}) };
}
