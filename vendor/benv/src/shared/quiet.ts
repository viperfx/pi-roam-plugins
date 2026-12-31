// How long a thread at work has been quiet: Pi knows when each last did something, which a run that hangs leaves behind.
// A long build is as quiet, so the words say only that. No page code; `use-quiet.ts` has the clock.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { SubagentRow } from "@earendil-works/pi-roam/v1/sessions";

/** From when on a thread at work is called quiet, and one that was never heard of no longer starting. */
export const QUIET_MS = 10 * 60_000;
export const UNHEARD_MS = 2 * 60_000;

/** What is known of the time: now, and when the page first saw each thread nothing was heard of yet. */
export type Clock = { readonly now: number; readonly seen: ReadonlyMap<string, number> };

/** A clock nothing is quiet by. */
export const NO_CLOCK: Clock = { now: 0, seen: new Map() };

/** Whether nothing was heard of a thread though it should have started long ago: its worker's news was lost, or it hangs. */
export function isUnheard({ conversation, lastActivityAt }: SubagentRow, { now, seen }: Clock): boolean {
	return lastActivityAt === 0 && now - (seen.get(conversation) ?? now) >= UNHEARD_MS;
}

/** For how many minutes a thread at work did nothing; none while that is short. */
export function quietMinutes({ run, lastActivityAt }: SubagentRow, { now }: Clock): number | undefined {
	if (run.kind !== "busy" || lastActivityAt === 0 || now - lastActivityAt < QUIET_MS) return undefined;
	return Math.floor((now - lastActivityAt) / 60_000);
}

/** When this page first saw a thread nothing was heard of, by session: every place that shows it goes by the same. */
const first = new Map<SessionId, ReadonlyMap<string, number>>();
const NOTHING: ReadonlyMap<string, number> = new Map();

/** Those of session `session`. */
export const seenIn = (session: SessionId): ReadonlyMap<string, number> => first.get(session) ?? NOTHING;

/** Notes the threads of `rows` nothing was heard of yet, and forgets those that said something. */
export function noteUnheard(session: SessionId, rows: readonly SubagentRow[], now: number): void {
	const seen = new Map(seenIn(session));
	for (const { conversation, lastActivityAt } of rows)
		if (lastActivityAt !== 0) seen.delete(conversation);
		else if (!seen.has(conversation)) seen.set(conversation, now);
	first.set(session, seen);
}
