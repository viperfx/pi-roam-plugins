// Shared wire schemas, the owner preference, and the server contract for `viperfx.board` (native-only). The service is
// reached by the session worker (the `delegate_to_board` / `reply_to_task` / list / get / status tools). The plugin's
// own SQLite store is the SOLE task store — there is no external board. A delegated task wakes its bot over the bot's
// webhook (the task text + a single-use callback URL + nonce in the body); the bot POSTs its result straight back to
// Pi's `crossSite` route, which delivers it into the origin session. The worker only talks to this service.

import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { boardPlugin } from "./plugin.ts";

/** The base/prefix for per-project sub-channels, and the channel a task falls back to with no project or in flat mode. */
export const DEFAULT_FALLBACK_CHANNEL = "work";
/** How a delegated task's channel (label/grouping) is chosen: per-project sub-channel (default) or the flat fallback. */
export const DEFAULT_CHANNEL_MODE = "project";
/** How short a completed task's result may be before it is NOT turned into a document. */
export const DEFAULT_MIN_RESULT_CHARS = 200;
/** Default age (hours) after which an un-answered pending task is flagged "stale" in the pane; `0` turns the cue off. */
export const DEFAULT_STALE_HOURS = 24;
/** Default minutes a delegated task may stay pending before the server watchdog times it out; `0` disables the watchdog. */
export const DEFAULT_TASK_TIMEOUT_MINUTES = 30;
/** The default base URL a bot POSTs its native result to: Pi's tailnet HTTP front on forge (the crossSite route host). */
export const DEFAULT_CALLBACK_BASE_URL = "https://forge.tail87a29.ts.net";

// The synchronous `delegate_and_wait` primitive blocks a server-side method until the bot's result is recorded or a
// timeout elapses. Chord puts NO fixed duration on a live method call ("Timeouts are host options; no fixed numbers in
// the code" — chord/docs/design.md), and a worker is only stopped after five IDLE minutes, never while it is actively
// awaiting an outstanding call. So there is no hard cap to design against; the limit is pragmatic, since a process
// restart loses the in-memory waiter (the async path + the watchdog then cover the task). The wait is therefore kept
// short by default and capped — it is for FAST bots; slow ones use the async `delegate_to_board` + the watchdog.
/** The default minutes `delegate_and_wait` blocks before giving up and timing the task out. */
export const DEFAULT_WAIT_TIMEOUT_MINUTES = 5;
/** The smallest wait a caller may request. */
export const MIN_WAIT_TIMEOUT_MINUTES = 1;
/** The largest wait a caller may request — a blocking call never ties a worker up longer than this. */
export const MAX_WAIT_TIMEOUT_MINUTES = 15;

/**
 * Owner-configurable settings. A master switch (off by default), how a task's channel (a store/pane label) is chosen,
 * whether a delegated-to bot is woken, the bot webhook / catalog dirs, the sidebar fold, saving results as documents,
 * and the base URL of Pi's HTTP front the bot POSTs its result back to. No external board, token, or profile exists.
 */
export const BoardConfigSchema = obj({
	/** Master switch. Off by default: the tools refuse and the result route answers 404 until the owner opts in. */
	enabled: bool(),
	/** How a task's channel (label) is chosen: `project` -> `<fallbackChannel>/<project-slug>`, `flat` -> always `fallbackChannel`. */
	channelMode: str({ min: 1, max: 20 }),
	/** The base/fallback channel: the per-project prefix, and the channel used in flat mode or when no project resolves. */
	fallbackChannel: str({ min: 1, max: 200 }),
	/** Whether delegating a task to a `bot` also wakes that bot via its webhook. On by default; a global off switch. */
	wakeBots: bool(),
	/** Base dir for the per-bot webhook config files (`~` expanded). Empty = the default `~/.config/grok-bot`. */
	grokBotDir: str({ max: 1000 }),
	/** Override for the bot-catalog file path (`~` expanded). Empty = `<grokBotDir>/catalog.json`. NON-SECRET. */
	catalogFile: str({ max: 1000 }),
	/** Whether the optional coding-rail Board fold shows (a quiet row with this project's open-task count). On by default. */
	showRailFold: bool(),
	/** Whether a completed delegated task's result is also saved as a durable Roam Markdown document. On by default. */
	resultsAsDocuments: bool(),
	/** The smallest result (in characters) that is turned into a document; shorter ones are skipped. */
	minResultChars: int({ min: 0, max: 100_000 }),
	/** The base URL for the native callback route (`<base>/x/viperfx.board/result/<taskId>`): Pi's tailnet HTTP front. NON-SECRET. */
	callbackBaseUrl: str({ min: 1, max: 500 }),
	/** Hours a pending task may wait before the pane flags it "stale" (push-only board; `0` turns the cue off). */
	staleHours: int({ min: 0, max: 100_000 }),
	/**
	 * Minutes a delegated task may stay pending before the server-side watchdog closes it out: it marks the task timed
	 * out, sends a clear "no result" message into the origin session (so a waiting caller un-blocks), and refreshes the
	 * pane. `0` disables the watchdog. Generous by default (research bots take minutes).
	 */
	taskTimeoutMinutes: int({ min: 0, max: 100_000 }),
});
export type BoardConfig = Static<typeof BoardConfigSchema>;

/** The off-by-default configuration. Waking a delegated-to bot is on by default. */
export const DEFAULT_BOARD_CONFIG: BoardConfig = {
	enabled: false,
	channelMode: DEFAULT_CHANNEL_MODE,
	fallbackChannel: DEFAULT_FALLBACK_CHANNEL,
	wakeBots: true,
	grokBotDir: "",
	catalogFile: "",
	showRailFold: true,
	resultsAsDocuments: true,
	minResultChars: DEFAULT_MIN_RESULT_CHARS,
	callbackBaseUrl: DEFAULT_CALLBACK_BASE_URL,
	staleHours: DEFAULT_STALE_HOURS,
	taskTimeoutMinutes: DEFAULT_TASK_TIMEOUT_MINUTES,
};

/**
 * Owner preference holding the board configuration, synced into the store for the principal-less result route.
 *
 * v9 is the NATIVE-ONLY rewrite: the external-board fields (`boardUrl`, `channel`, `tokenFilePath`, `profilePrefix`,
 * `boardWebUrl`, `forwardReplies`) are dropped, and `nativeCallback` (the return path) is now always on, so its toggle
 * is dropped too. The migration keeps every field that survives (enable, channel mode, fallback channel, waking, bot
 * dir / catalog, rail fold, result documents + threshold, callback base URL), filling any missing one with its
 * default, and discards the removed fields. v11 adds `taskTimeoutMinutes` (the watchdog), filled with its default.
 */
export const BoardPreference = boardPlugin.preference<BoardConfig>("config", {
	version: 11,
	schema: BoardConfigSchema,
	default: DEFAULT_BOARD_CONFIG,
	migrate: (old: unknown): BoardConfig => {
		const prev = (old ?? {}) as Partial<BoardConfig> & Record<string, unknown>;
		return {
			enabled: typeof prev.enabled === "boolean" ? prev.enabled : false,
			channelMode: prev.channelMode === "flat" ? "flat" : DEFAULT_CHANNEL_MODE,
			fallbackChannel:
				typeof prev.fallbackChannel === "string" && prev.fallbackChannel.trim() !== ""
					? prev.fallbackChannel
					: DEFAULT_FALLBACK_CHANNEL,
			wakeBots: typeof prev.wakeBots === "boolean" ? prev.wakeBots : true,
			grokBotDir: typeof prev.grokBotDir === "string" ? prev.grokBotDir : "",
			catalogFile: typeof prev.catalogFile === "string" ? prev.catalogFile : "",
			showRailFold: typeof prev.showRailFold === "boolean" ? prev.showRailFold : true,
			resultsAsDocuments: typeof prev.resultsAsDocuments === "boolean" ? prev.resultsAsDocuments : true,
			minResultChars:
				typeof prev.minResultChars === "number" && prev.minResultChars >= 0
					? prev.minResultChars
					: DEFAULT_MIN_RESULT_CHARS,
			callbackBaseUrl:
				typeof prev.callbackBaseUrl === "string" && prev.callbackBaseUrl.trim() !== ""
					? prev.callbackBaseUrl
					: DEFAULT_CALLBACK_BASE_URL,
			staleHours:
				typeof prev.staleHours === "number" && prev.staleHours >= 0 ? prev.staleHours : DEFAULT_STALE_HOURS,
			taskTimeoutMinutes:
				typeof prev.taskTimeoutMinutes === "number" && prev.taskTimeoutMinutes >= 0
					? prev.taskTimeoutMinutes
					: DEFAULT_TASK_TIMEOUT_MINUTES,
		};
	},
});

/** A task as the tools summarize it. */
export const TaskSummarySchema = obj({
	id: str(),
	text: str(),
	/** `pending`, `completed`, or `failed`. */
	state: str(),
	bot: union([str(), nul()]),
	createdAt: str(),
});
export type TaskSummary = Static<typeof TaskSummarySchema>;

/** A task with its outcome, as `getTask` returns it. */
export const TaskDetailSchema = obj({
	id: str(),
	text: str(),
	state: str(),
	bot: union([str(), nul()]),
	createdAt: str(),
	/** The returned result text (completed), else `null`. */
	result: union([str(), nul()]),
	/** The returned error text (failed), else `null`. */
	reason: union([str(), nul()]),
});
export type TaskDetail = Static<typeof TaskDetailSchema>;

/** The outcome of delegating a task: the minted task id, its (pending) state, its channel, and whether it is tracked. */
export const DelegateResultSchema = obj({
	taskId: str(),
	state: str(),
	channel: str(),
	bot: union([str(), nul()]),
	/** Whether the task was recorded for deliver-back (always true on success; here for clarity in the tool's output). */
	tracked: bool(),
	/** Whether the target bot's wake webhook was fired and answered 2xx. False when disabled, no bot, or the wake failed. */
	woke: bool(),
	/** The bot's catalog `taskHint` when present (how best to frame its task) — handy for the agent; never a secret. */
	taskHint: opt(str()),
	/** Set only when the delegate was REFUSED because `bot` is unknown (no catalog entry and no webhook `.env`). */
	error: opt(str()),
	/** The known bot slugs, included alongside `error`, so the caller can pick one (or call `list_bots`). */
	knownBots: opt(arr(str())),
});
export type DelegateResult = Static<typeof DelegateResultSchema>;

/**
 * The outcome of `delegate_and_wait`: the SYNCHRONOUS sibling of `delegate`. It wakes the bot exactly as `delegate`
 * does, then BLOCKS until the bot's result is recorded or the wait times out, and returns INLINE. `state` is
 * `completed` (the bot answered; `result` carries its text), `failed` (the bot reported an error; `error` carries the
 * reason), `timeout` (no result within the wait; `error` says so — the task is marked timed out, a late result is still
 * accepted), or `""` when the delegate was REFUSED because `bot` was unknown (`error` + `knownBots`, no task created).
 */
export const DelegateWaitResultSchema = obj({
	/** The minted task's id (empty only when the bot was unknown and no task was created). */
	taskId: str(),
	/** `completed`, `failed`, `timeout`, or `""` (the bot was unknown and the delegate was refused). */
	state: str(),
	/** The bot's result text, set only when `state` is `completed`. */
	result: opt(str()),
	/** The failure/timeout reason, or the unknown-bot message, set when `state` is `failed`/`timeout`/`""`. */
	error: opt(str()),
	/** The known bot slugs, included alongside `error` on an unknown-bot refusal, so the caller can pick one. */
	knownBots: opt(arr(str())),
});
export type DelegateWaitResult = Static<typeof DelegateWaitResultSchema>;

/**
 * The outcome of pinging a bot for liveness. A ping is a tiny tracked task: the return is SYNCHRONOUS for the wake
 * signal (`woke` — whether the bot's webhook accepted), while the round-trip heartbeat arrives ASYNCHRONOUSLY as a
 * normal board result delivered into the session (or, if none comes, the watchdog's timeout notice). `taskId` is the
 * ping task's id (watch it with `get_task`). A refused unknown bot carries `error` + `knownBots` and no task.
 */
export const PingResultSchema = obj({
	bot: union([str(), nul()]),
	/** The minted ping task's id (empty when the bot was unknown and no task was created). */
	taskId: str(),
	/** Whether the bot's wake webhook fired and answered 2xx (false when waking is off, no bot, or the wake failed). */
	woke: bool(),
	/** Whether the ping task was recorded (true on success; false only when the bot was unknown). */
	tracked: bool(),
	/** A short human note on what to expect (the heartbeat arrives in-session; a silent bot yields a timeout notice). */
	note: opt(str()),
	/** Set only when the ping was REFUSED because `bot` is unknown (no catalog entry and no webhook `.env`). */
	error: opt(str()),
	/** The known bot slugs, included alongside `error`, so the caller can pick one (or call `list_bots`). */
	knownBots: opt(arr(str())),
});
export type PingResult = Static<typeof PingResultSchema>;

/** A roster bot as `listBots` reports it: catalog detail (empty strings when absent) and whether it is wired. */
export const BotListingSchema = obj({
	slug: str(),
	name: str(),
	purpose: str(),
	taskHint: str(),
	wired: bool(),
});
export type BotListing = Static<typeof BotListingSchema>;

/** The outcome of replying to (and re-waking) a delegated task: whether it was re-opened and whether the bot was woken. */
export const ReplyTaskResultSchema = obj({
	taskId: str(),
	/** Whether the follow-up was accepted (the task was found and re-opened for a fresh delivery round). */
	posted: bool(),
	/** Whether the task's bot's wake webhook was fired and answered 2xx (false when disabled, no bot, or it failed). */
	woke: bool(),
});
export type ReplyTaskResult = Static<typeof ReplyTaskResultSchema>;

/** One task as the live Board pane draws it: the slim, project-scoped row `listProjectTasks` returns (see `src/view.ts`). */
export const ProjectTaskRowSchema = obj({
	id: str(),
	channel: str(),
	text: str(),
	state: str(),
	/** The target bot, `null` when none. */
	bot: union([str(), nul()]),
	/** Unused in the native board (always `null`); kept for the pane view's shape. */
	claimUntil: union([str(), nul()]),
	/** A short snippet of the result (completed) or error (failed); `null` while the task is still pending. */
	resultSnippet: union([str(), nul()]),
	createdAt: str(),
	/** Whether THIS session delegated the task. */
	isMine: bool(),
	/** The durable Roam document saved for a completed result, `null` when none: the pane links to it. */
	docId: union([str(), nul()]),
	/** The workspace that document lives in (with `docId`, the pane builds a link target), `null` when none. */
	docWorkspace: union([str(), nul()]),
});
export type ProjectTaskRow = Static<typeof ProjectTaskRowSchema>;

/** The live, project-scoped board the pane shows: the resolved channel, the project name (or `null`), and its tasks. */
export const ProjectTasksResultSchema = obj({
	/** The channel the tasks are grouped under (`<fallbackChannel>/<project-slug>` in per-project mode, else the fallback). */
	channel: str(),
	/** The session's resolved Roam project name, `null` for a scratch session or in flat mode. */
	project: union([str(), nul()]),
	tasks: arr(ProjectTaskRowSchema),
});
export type ProjectTasksResult = Static<typeof ProjectTasksResultSchema>;

/**
 * A second, READ-ONLY remote scoped to one session: the live, project-scoped board the Board pane shows, pushed
 * reactively. Its single state member `board` is the same `ProjectTasksResult` `listProjectTasks` returns; the server
 * follows an in-memory snapshot it refreshes whenever the store changes for a viewed channel (a delegate, a follow-up,
 * or a returned result), so the pane re-renders the instant the snapshot changes — no web-side poll timer. Kept
 * separate from `BoardService` so the write surface and the read-only live view have separate admission. Owner-only.
 */
export const ProjectBoard = boardPlugin.remote("project-board", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { board: ProjectTasksResultSchema },
	methods: {},
});

/** The plugin's current state, for the tools and the Preferences pane. */
export const StatusSchema = obj({
	enabled: bool(),
	/** Tasks delegated and still awaiting their result (pending). */
	tracked: int({ min: 0 }),
	/** Tasks whose result has been delivered back to its origin session. */
	delivered: int({ min: 0 }),
	/** Tasks whose result has been saved as a durable Roam document. */
	documents: int({ min: 0 }),
});
export type Status = Static<typeof StatusSchema>;

/**
 * The server service. The worker calls it to delegate / reply / list / get / status; the native result route and the
 * preference sync live in the same server facet (not exposed as methods).
 */
export const BoardService = boardPlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		delegate: method(
			obj({
				/** The origin session (the worker passes its own; a worker may only delegate for its own session). */
				session: SessionId,
				task: str({ min: 1, max: 20_000 }),
				bot: opt(str({ max: 200 })),
			}),
			DelegateResultSchema,
		),
		/**
		 * The SYNCHRONOUS delegate: mints + wakes the task exactly as `delegate`, then blocks server-side until the bot's
		 * result is recorded or `timeoutMinutes` elapses, returning the outcome inline. For fast bots and for composing a
		 * bot step inside a Kurowire grid (the agent gets the real result in one turn, then ends its turn so the grid
		 * delivers the REAL answer up the chain). Slow bots still use the async `delegate` + the watchdog.
		 */
		delegateAndWait: method(
			obj({
				session: SessionId,
				task: str({ min: 1, max: 20_000 }),
				bot: opt(str({ max: 200 })),
				timeoutMinutes: opt(int({ min: MIN_WAIT_TIMEOUT_MINUTES, max: MAX_WAIT_TIMEOUT_MINUTES })),
			}),
			DelegateWaitResultSchema,
		),
		listBots: method(obj({}), obj({ bots: arr(BotListingSchema) })),
		/**
		 * Pings a bot for liveness: mints a tiny tracked ping task, wakes the bot (the synchronous `woke` signal), and
		 * lets the bot's heartbeat return through the normal native result route into the origin session. The worker
		 * passes its own `session`.
		 */
		pingBot: method(obj({ session: SessionId, bot: str({ min: 1, max: 200 }) }), PingResultSchema),
		listTasks: method(
			obj({ session: SessionId, filter: opt(str({ max: 50 })) }),
			obj({ tasks: arr(TaskSummarySchema) }),
		),
		getTask: method(obj({ id: str({ min: 1, max: 100 }) }), TaskDetailSchema),
		/**
		 * Re-wakes a task THIS session delegated (by `taskId`) with the follow-up `text` as a fresh native task, and
		 * re-opens it for another delivery round. The worker passes its own `session`; a worker may only reply to a task
		 * it delegated (looked up in the store).
		 */
		replyToTask: method(
			obj({ session: SessionId, taskId: str({ min: 1, max: 100 }), text: str({ min: 1, max: 20_000 }) }),
			ReplyTaskResultSchema,
		),
		/**
		 * The live, project-scoped board for `session`: resolves the session's project channel (the same grouping
		 * `delegate` uses) and returns its stored tasks as slim rows. Read-only; the Board pane reads it.
		 */
		listProjectTasks: method(obj({ session: SessionId }), ProjectTasksResultSchema),
		/**
		 * Archives (hides from the board) one or more tasks by id — the owner clearing stale/answered tasks from the
		 * pane. The rows stay in the store (history is not destroyed); they are just excluded from every snapshot. The
		 * server pushes a fresh snapshot for each touched channel. Returns how many rows were newly archived.
		 */
		dismissTasks: method(
			obj({ session: SessionId, taskIds: arr(str({ min: 1, max: 100 }), { max: 500 }) }),
			obj({ dismissed: int({ min: 0 }) }),
		),
		status: method(obj({}), StatusSchema),
	},
});
