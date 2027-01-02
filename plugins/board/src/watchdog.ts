// The timeout watchdog, pure and injectable so it unit-tests without a server, SQLite, or a live session. The native
// board is PUSH-ONLY: if a delegated-to bot never POSTs its result, the task sits `pending` forever and whatever
// delegated it (often a closed-room grid agent) waits indefinitely. The watchdog closes such a task out gracefully —
// it marks the task timed out, sends a clear "no result" message into the ORIGIN session (so the waiting caller
// un-blocks and can proceed), and refreshes the pane.
//
// It runs server-side on a short cadence for the whole BoardService lifetime, plus once at startup (so a task that
// timed out while Pi was down is closed on the next load). Everything is DURABLE (the state lives in the store) and
// IDEMPOTENT (the store's `recordTimeout` only claims a still-pending task, so each task times out exactly once). A
// late result that arrives AFTER a timeout is still accepted by the result route (the nonce is never consumed by a
// timeout), overwriting the timeout outcome with the real one.

import { createHash } from "node:crypto";
import type { TimeoutCandidate } from "../store.ts";

/** The fixed cadence (ms) the server sweeps for timed-out tasks. Independent of the (minutes-scale) timeout itself. */
export const SWEEP_INTERVAL_MS = 60_000;

/** Converts a timeout in whole minutes to milliseconds; `0` (disabled) stays `0`. */
export function timeoutMsOf(minutes: number): number {
	return Math.max(0, Math.floor(minutes)) * 60_000;
}

/**
 * Selects the pending tasks that have waited past the timeout. A non-positive `timeoutMs` disables the watchdog (none
 * selected). A task is timed out when `nowMs - wakedAtMs >= timeoutMs` — measured from the last (re)wake, so a
 * `reply_to_task` re-wake restarts the clock.
 */
export function selectTimedOut(
	candidates: readonly TimeoutCandidate[],
	nowMs: number,
	timeoutMs: number,
): TimeoutCandidate[] {
	if (timeoutMs <= 0) return [];
	return candidates.filter((c) => nowMs - c.wakedAtMs >= timeoutMs);
}

/** The reason text stored on a timed-out task (and shown as its failed-outcome snippet). */
export function timeoutReason(bot: string | null, timeoutMs: number): string {
	const minutes = Math.round(timeoutMs / 60_000);
	const who = bot ? `bot ${bot}` : "the bot";
	return `No response from ${who} within ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/**
 * The in-session message delivered when a task times out: a plain board report so the agent un-blocks and can act —
 * proceed without the result, re-wake the bot, or ping it. The task text is quoted verbatim (capped).
 */
export function buildTimeoutMessage(args: {
	readonly taskId: string;
	readonly bot: string | null;
	readonly taskText: string;
	readonly timeoutMs: number;
}): string {
	const { taskId, bot, taskText, timeoutMs } = args;
	const minutes = Math.round(timeoutMs / 60_000);
	const who = bot ? `bot=${bot}` : "no bot";
	const lines: string[] = [];
	lines.push(
		`Board task #${taskId} (${who}) timed out — no result after ${minutes} minute${minutes === 1 ? "" : "s"}.`,
	);
	lines.push("");
	lines.push(`Task: ${taskText}`);
	lines.push("");
	lines.push(
		"Proceeding without it is safe. To retry, re-wake the bot with reply_to_task, or check it is alive with ping_bot. A late result, if it still arrives, will be delivered here.",
	);
	return lines.join("\n").slice(0, 20_000);
}

/**
 * The idempotency key for the timeout notice: `board-timeout-<taskId>-<h>`, where `h` is a short hash of the round's
 * nonce (or the waked-at time when no nonce). Round-scoped like the result delivery, so a re-woken task that times out
 * again in a later round still delivers a distinct notice, while a single round's notice is deduplicated at the session.
 */
export function timeoutRequestId(taskId: string, roundKey: string): string {
	const h = createHash("sha256").update(roundKey).digest("hex").slice(0, 12);
	return `board-timeout-${taskId}-${h}`;
}

/** The injectable store/deliver seams the sweep needs (wired to `BoardStore` + `SessionControl.send` + the pane hub). */
export interface SweepDeps {
	/** Atomically claims a still-pending task as timed out (idempotent); reports whether THIS call claimed it. */
	readonly recordTimeout: (taskId: string, reason: string, nowMs: number) => boolean;
	/** Delivers the timeout notice into the origin session (idempotent on `requestId`). Best-effort; may throw. */
	readonly send: (args: { session: string; text: string; requestId: string }) => Promise<void>;
	/** Refreshes the pushed pane snapshot for a channel whose store changed. */
	readonly refresh: (channel: string) => void;
}

/** What one sweep did: how many tasks it claimed as timed out, and how many in-session notices it delivered. */
export interface SweepResult {
	readonly timedOut: number;
	readonly notified: number;
}

/**
 * Sweeps one batch of timed-out tasks: for each, claim the timeout in the store (idempotent — skip if another sweep or
 * a late result already closed it), then best-effort deliver the in-session notice and refresh that channel's pane. A
 * delivery that throws is swallowed (logged by the caller): the task is already marked timed out, so it is never
 * re-claimed; the notice is the only thing lost, and a late result can still arrive. Returns the counts.
 */
export async function sweepTimeouts(args: {
	readonly candidates: readonly TimeoutCandidate[];
	readonly nowMs: number;
	readonly timeoutMs: number;
	readonly deps: SweepDeps;
}): Promise<SweepResult> {
	const { candidates, nowMs, timeoutMs, deps } = args;
	const due = selectTimedOut(candidates, nowMs, timeoutMs);
	let timedOut = 0;
	let notified = 0;
	const touched = new Set<string>();
	for (const task of due) {
		const reason = timeoutReason(task.bot, timeoutMs);
		if (!deps.recordTimeout(task.taskId, reason, nowMs)) continue;
		timedOut++;
		touched.add(task.channel);
		try {
			await deps.send({
				session: task.session,
				text: buildTimeoutMessage({ taskId: task.taskId, bot: task.bot, taskText: task.text, timeoutMs }),
				requestId: timeoutRequestId(task.taskId, task.nonce ?? String(task.wakedAtMs)),
			});
			notified++;
		} catch {
			/* best-effort: the task is already marked timed out; only the notice is lost */
		}
	}
	for (const channel of touched) deps.refresh(channel);
	return { timedOut, notified };
}
