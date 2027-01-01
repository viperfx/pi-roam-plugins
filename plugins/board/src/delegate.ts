// The delegate orchestration, pure and injectable so it unit-tests without a server, SQLite, or the network — and so
// that, by construction, there is NO external board call: the only outbound effect is waking the bot's webhook (the
// injected `wake` seam). Delegating a task mints a local task id and a single-use nonce, inserts the task row, and
// wakes the bot with the task text + callback URL + nonce in its body. The bot POSTs its result straight back to Pi.

import type { BotListing, DelegateResult } from "../contract.ts";
import { findBot, refuseUnknownBot } from "./catalog.ts";

/** The injectable seams `runDelegate` needs, wired in the server facet to the store, the catalog, and `wakeBot`. */
export interface DelegateDeps {
	/** Whether waking a delegated-to bot is enabled globally. */
	readonly wakeBots: boolean;
	/** The known roster bots (catalog + wired), for the unknown-bot guard and the `taskHint`. */
	readonly listBots: () => BotListing[];
	/** Resolves the session's project channel (the store/pane grouping label). */
	readonly resolveChannel: (session: string) => Promise<string>;
	/** Mints the next task id from the store's counter. */
	readonly nextTaskId: () => string;
	/** Mints a single-use native-callback nonce. */
	readonly mintNonce: () => string;
	/** Builds the callback URL a bot POSTs its result to for a task id. */
	readonly callbackUrlFor: (taskId: string) => string;
	/** Inserts the freshly-delegated task row with its nonce. */
	readonly insertTask: (args: {
		readonly taskId: string;
		readonly session: string;
		readonly bot: string | null;
		readonly text: string;
		readonly channel: string;
		readonly nonce: string;
		readonly nowMs: number;
	}) => void;
	/** Wakes the bot's webhook with the task text + callback URL + nonce; fail-open (never throws, false on any failure). */
	readonly wake: (args: {
		readonly bot: string;
		readonly taskId: string;
		readonly task: string;
		readonly callbackUrl: string;
		readonly nonce: string;
	}) => Promise<boolean>;
	/** The current wall-clock, in ms (injected so a test is deterministic). */
	readonly now: () => number;
}

/**
 * Delegates a task natively: resolve its channel, guard an unknown bot (refuse WITHOUT creating a task), mint the id +
 * nonce, insert the row, and wake the bot. Returns the delegate result. There is no board posting — the only side
 * effects are the store insert and the fail-open wake.
 */
export async function runDelegate(
	args: { readonly session: string; readonly task: string; readonly bot?: string | undefined },
	deps: DelegateDeps,
): Promise<DelegateResult> {
	const { session, task, bot } = args;
	const channel = await deps.resolveChannel(session);

	// Unknown-bot guard: when a bot is named but has no catalog entry and no webhook `.env`, refuse without creating a
	// task, returning the known slugs so the caller can pick one or call `list_bots`.
	let taskHint: string | undefined;
	if (bot) {
		const listing = deps.listBots();
		const entry = findBot(listing, bot);
		if (!entry) {
			const { error, knownBots } = refuseUnknownBot(bot, listing);
			return { taskId: "", state: "", channel, bot, tracked: false, woke: false, error, knownBots };
		}
		if (entry.taskHint) taskHint = entry.taskHint;
	}

	const taskId = deps.nextTaskId();
	const nonce = deps.mintNonce();
	deps.insertTask({ taskId, session, bot: bot ?? null, text: task, channel, nonce, nowMs: deps.now() });

	// Fire-and-wait the wake AFTER the task is stored. Strictly fail-open: `wake` never throws and returns false on any
	// failure (no config, missing keys, non-2xx, timeout). The callback URL + nonce travel in the wake body.
	const woke =
		deps.wakeBots && bot
			? await deps.wake({ bot, taskId, task, callbackUrl: deps.callbackUrlFor(taskId), nonce })
			: false;

	return {
		taskId,
		state: "pending",
		channel,
		bot: bot ?? null,
		tracked: true,
		woke,
		...(taskHint !== undefined ? { taskHint } : {}),
	};
}
