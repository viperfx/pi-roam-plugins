// The reply (follow-up) orchestration, pure and injectable so it unit-tests without a server, SQLite, or the network.
// Replying to a task THIS session delegated re-wakes its bot with the follow-up text as a fresh native task and
// re-opens the task for another delivery round (a fresh single-use nonce). There is no board thread — the follow-up is
// just another wake, and its answer returns through the same native result route. Ownership is enforced by the caller
// via the store mapping (a worker may only reply to a task it delegated).

import type { TrackedTask } from "../store.ts";

/** The injectable seams `runReply` needs, wired in the server facet to the store and `wakeBot`. */
export interface ReplyDeps {
	readonly wakeBots: boolean;
	/** The delegated task's mapping by id, or `undefined` when this plugin never delegated it. */
	readonly trackedTaskById: (taskId: string) => TrackedTask | undefined;
	/** Re-opens the task for a fresh delivery round (clears its outcome/delivered). */
	readonly reopenTask: (taskId: string) => boolean;
	/** Mints a single-use native-callback nonce. */
	readonly mintNonce: () => string;
	/** Issues the fresh nonce for the task's new round. */
	readonly setNativeNonce: (taskId: string, nonce: string) => void;
	/** Builds the callback URL for the task id. */
	readonly callbackUrlFor: (taskId: string) => string;
	/** Wakes the bot's webhook; fail-open (never throws, false on any failure). */
	readonly wake: (args: {
		readonly bot: string;
		readonly taskId: string;
		readonly task: string;
		readonly callbackUrl: string;
		readonly nonce: string;
	}) => Promise<boolean>;
}

/** The outcome of a reply attempt: `not-owned` when the caller did not delegate the task; else the re-wake result. */
export type ReplyOutcome =
	| { readonly kind: "not-owned" }
	| { readonly kind: "done"; readonly posted: boolean; readonly woke: boolean };

/**
 * Replies to (and re-wakes) a task. Refuses (`not-owned`) when the task is not tracked for this session. Otherwise it
 * re-opens the task for a fresh round and re-wakes its bot with the follow-up text as the new task (a fresh nonce). The
 * re-open and the wake are strictly fail-open; `posted` reports whether the task was re-opened, `woke` whether the
 * webhook answered 2xx.
 */
export async function runReply(
	args: { readonly session: string; readonly taskId: string; readonly text: string },
	deps: ReplyDeps,
): Promise<ReplyOutcome> {
	const tracked = deps.trackedTaskById(args.taskId);
	if (!tracked || tracked.session !== args.session) return { kind: "not-owned" };

	const posted = deps.reopenTask(args.taskId);
	const bot = tracked.bot;
	let woke = false;
	if (deps.wakeBots && bot) {
		const nonce = deps.mintNonce();
		deps.setNativeNonce(args.taskId, nonce);
		woke = await deps.wake({
			bot,
			taskId: args.taskId,
			task: args.text,
			callbackUrl: deps.callbackUrlFor(args.taskId),
			nonce,
		});
	}
	return { kind: "done", posted, woke };
}
