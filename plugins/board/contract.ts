// Shared wire schemas, the owner preference, and the server contract for `viperfx.board`. The service is reached by
// the session worker (the `delegate_to_board` / list / get / claim / complete / fail tools); the deliver-back loop and
// pref sync run inside the server facet. All board I/O is plain HTTP on the server (the Pi server cannot call MCP but
// can make HTTP); the worker only talks to this service.

import {
	arr,
	bool,
	int,
	map,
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

/** The default board API origin on forge: `vb serve` listens on `127.0.0.1:4100`, API under `/api/board`. */
export const DEFAULT_BOARD_URL = "http://127.0.0.1:4100";
/** The delegation queue channel, used as the base/prefix for per-project sub-channels (DEPLOYMENT.md §6). */
export const DEFAULT_CHANNEL = "work";
/** The channel a task falls back to when per-project routing is off or the session resolves to no project. */
export const DEFAULT_FALLBACK_CHANNEL = "work";
/** How a delegated task's channel is chosen: per-project sub-channel (default) or the flat fallback channel. */
export const DEFAULT_CHANNEL_MODE = "project";
/** The board-profile prefix an agent writes under: posts show as "pi via viperfx", one actor per session (`pi/<id>`). */
export const DEFAULT_PROFILE_PREFIX = "pi";
/** The human-facing (tailnet) board URL, used only for the clickable link inside a result document. Non-secret. */
export const DEFAULT_BOARD_WEB_URL = "https://forge.tail87a29.ts.net:4325";
/** How short a completed task's result (plus its replies) may be before it is NOT turned into a document. */
export const DEFAULT_MIN_RESULT_CHARS = 200;
/** How long the deliver-back loop long-polls the doorbell before falling through to a reconcile pass. */
export const DOORBELL_WAIT_SECONDS = 25;
/** The default base URL a bot POSTs its native result to: Pi's tailnet HTTP front on forge (the crossSite route host). */
export const DEFAULT_CALLBACK_BASE_URL = "https://forge.tail87a29.ts.net";
/** The per-request HTTP deadline for board reads/writes the worker triggers (ms). */
export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Owner-configurable settings, mirroring `viperfx.dreamwiki`'s wiring: a master switch (off by default), the board
 * origin, the channel, an optional owner-token file path (empty = the sha256 default `vb serve` writes), and the
 * profile prefix. The owner token itself is NEVER part of this config — it is read on the machine at call time.
 */
export const BoardConfigSchema = obj({
	/** Master switch. Off by default: the tools refuse and the deliver-back loop idles until the owner opts in. */
	enabled: bool(),
	/** The board origin, e.g. http://127.0.0.1:4100 (API base is this + `/api/board`). */
	boardUrl: str({ min: 1, max: 500 }),
	/** The delegation queue channel, used as the base/prefix for per-project sub-channels. */
	channel: str({ min: 1, max: 200 }),
	/** How a task's channel is chosen: `project` -> `<channel>/<project-slug>`, `flat` -> always `fallbackChannel`. */
	channelMode: str({ min: 1, max: 20 }),
	/** The channel used when `channelMode` is `flat`, or when a session resolves to no project. */
	fallbackChannel: str({ min: 1, max: 200 }),
	/** Override for the owner-token file path (`~` expanded). Empty = the sha256 default for the API base. */
	tokenFilePath: str({ max: 1000 }),
	/** The `x-board-profile` prefix; a session delegates as `<prefix>/<sessionId>`. */
	profilePrefix: str({ min: 1, max: 100 }),
	/** Whether delegating a task to a `bot` also wakes that bot via its webhook. On by default; a global off switch. */
	wakeBots: bool(),
	/** Whether the deliver-back loop also forwards a running task's new replies (ack/progress) into the origin session. */
	forwardReplies: bool(),
	/** Base dir for the per-bot webhook config files (`~` expanded). Empty = the default `~/.config/grok-bot`. */
	grokBotDir: str({ max: 1000 }),
	/** Override for the bot-catalog file path (`~` expanded). Empty = `<grokBotDir>/catalog.json`. NON-SECRET. */
	catalogFile: str({ max: 1000 }),
	/** Whether the optional coding-rail Board fold shows (a quiet row with this project's open-task count). On by default. */
	showRailFold: bool(),
	/** Whether a completed delegated task's result is also saved as a durable Roam Markdown document. On by default. */
	resultsAsDocuments: bool(),
	/** The smallest result (result + replies, in characters) that is turned into a document; shorter ones are skipped. */
	minResultChars: int({ min: 0, max: 100_000 }),
	/** The human-facing (tailnet) board URL used for the clickable link in a result document (API base is still `boardUrl`). NON-SECRET. */
	boardWebUrl: str({ max: 500 }),
	/**
	 * Whether the NATIVE result callback is offered. Off by default: when false, behaviour is 100% unchanged (the wake
	 * body carries no callback, and the mounted `crossSite` result route matches no issued nonce). When true, `delegate`
	 * also mints a single-use nonce, persists it, and sends `callbackUrl` + `nonce` in the wake body; the bot may POST its
	 * result straight back to Pi. The board post and the deliver-back loop stay active either way (additive, reversible).
	 */
	nativeCallback: bool(),
	/** The base URL for the native callback route (`<base>/x/viperfx.board/result/<taskId>`): Pi's tailnet HTTP front. NON-SECRET. */
	callbackBaseUrl: str({ max: 500 }),
});
export type BoardConfig = Static<typeof BoardConfigSchema>;

/** The off-by-default configuration pointed at the live forge board. Waking a delegated-to bot is on by default. */
export const DEFAULT_BOARD_CONFIG: BoardConfig = {
	enabled: false,
	boardUrl: DEFAULT_BOARD_URL,
	channel: DEFAULT_CHANNEL,
	channelMode: DEFAULT_CHANNEL_MODE,
	fallbackChannel: DEFAULT_FALLBACK_CHANNEL,
	tokenFilePath: "",
	profilePrefix: DEFAULT_PROFILE_PREFIX,
	wakeBots: true,
	forwardReplies: true,
	grokBotDir: "",
	catalogFile: "",
	showRailFold: true,
	resultsAsDocuments: true,
	minResultChars: DEFAULT_MIN_RESULT_CHARS,
	boardWebUrl: DEFAULT_BOARD_WEB_URL,
	nativeCallback: false,
	callbackBaseUrl: DEFAULT_CALLBACK_BASE_URL,
};

/**
 * Owner preference holding the board configuration, synced into the store for the principal-less deliver-back loop.
 * v2 added `wakeBots` / `grokBotDir`; v3 added `catalogFile`; v4 added `forwardReplies`; v5 added `channelMode` /
 * `fallbackChannel` for per-project channel routing; v6 added `showRailFold` (the optional coding-rail Board fold);
 * v7 added `resultsAsDocuments` / `minResultChars` / `boardWebUrl` (saving a completed result as a durable document);
 * v8 added `nativeCallback` / `callbackBaseUrl` (the native result callback, off by default).
 * The migration fills missing fields in for an older value (waking + reply-forwarding default on, dir/catalog default
 * empty, per-project routing on with the existing `channel` as the base and a `work` fallback — so an existing flat
 * `work` install keeps delegating under `work` — the rail fold on, result-documents on with the default threshold and
 * the default tailnet board URL, the native callback OFF with the default tailnet front base).
 */
export const BoardPreference = boardPlugin.preference<BoardConfig>("config", {
	version: 8,
	schema: BoardConfigSchema,
	default: DEFAULT_BOARD_CONFIG,
	migrate: (old: unknown): BoardConfig => {
		const prev = (old ?? {}) as Partial<BoardConfig>;
		return {
			...DEFAULT_BOARD_CONFIG,
			...prev,
			wakeBots: typeof prev.wakeBots === "boolean" ? prev.wakeBots : true,
			forwardReplies: typeof prev.forwardReplies === "boolean" ? prev.forwardReplies : true,
			grokBotDir: typeof prev.grokBotDir === "string" ? prev.grokBotDir : "",
			catalogFile: typeof prev.catalogFile === "string" ? prev.catalogFile : "",
			channelMode: prev.channelMode === "flat" ? "flat" : DEFAULT_CHANNEL_MODE,
			fallbackChannel:
				typeof prev.fallbackChannel === "string" && prev.fallbackChannel.trim() !== ""
					? prev.fallbackChannel
					: DEFAULT_FALLBACK_CHANNEL,
			showRailFold: typeof prev.showRailFold === "boolean" ? prev.showRailFold : true,
			resultsAsDocuments: typeof prev.resultsAsDocuments === "boolean" ? prev.resultsAsDocuments : true,
			minResultChars:
				typeof prev.minResultChars === "number" && prev.minResultChars >= 0
					? prev.minResultChars
					: DEFAULT_MIN_RESULT_CHARS,
			boardWebUrl:
				typeof prev.boardWebUrl === "string" && prev.boardWebUrl.trim() !== ""
					? prev.boardWebUrl
					: DEFAULT_BOARD_WEB_URL,
			nativeCallback: typeof prev.nativeCallback === "boolean" ? prev.nativeCallback : false,
			callbackBaseUrl:
				typeof prev.callbackBaseUrl === "string" && prev.callbackBaseUrl.trim() !== ""
					? prev.callbackBaseUrl
					: DEFAULT_CALLBACK_BASE_URL,
		};
	},
});

/** A task as the tools summarize it. */
export const TaskSummarySchema = obj({
	id: str(),
	text: str(),
	state: str(),
	bot: union([str(), nul()]),
	labels: map(str()),
	createdAt: str(),
});
export type TaskSummary = Static<typeof TaskSummarySchema>;

/** A reply in a task's thread. */
export const ReplySchema = obj({ id: str(), text: str(), author: str(), createdAt: str() });

/** A task with its outcome and thread replies, as `getTask` returns it. */
export const TaskDetailSchema = obj({
	id: str(),
	text: str(),
	state: str(),
	bot: union([str(), nul()]),
	labels: map(str()),
	createdAt: str(),
	result: union([str(), nul()]),
	reason: union([str(), nul()]),
	replies: arr(ReplySchema),
});
export type TaskDetail = Static<typeof TaskDetailSchema>;

/** The outcome of delegating a task: the created task's id/state, its channel, and whether it is now tracked. */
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

/** A roster bot as `listBots` reports it: catalog detail (empty strings when absent) and whether it is wired. */
export const BotListingSchema = obj({
	slug: str(),
	name: str(),
	purpose: str(),
	taskHint: str(),
	wired: bool(),
});
export type BotListing = Static<typeof BotListingSchema>;

/** A claim outcome: the task id, its state after claiming, and the claim's lease expiry. */
export const ClaimResultSchema = obj({ taskId: str(), state: str(), until: str() });

/** A complete/fail outcome. */
export const WriteResultSchema = obj({ taskId: str(), state: str() });

/** The outcome of replying to (and re-waking) a delegated task: whether the reply posted and whether the bot was woken. */
export const ReplyTaskResultSchema = obj({
	taskId: str(),
	/** Whether the reply was posted on the task's board thread. */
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
	/** The target bot from the `bot=` label, `null` when none. */
	bot: union([str(), nul()]),
	/** The claim lease expiry (ISO) for a claimed task, else `null`. */
	claimUntil: union([str(), nul()]),
	/** A short snippet of the result (completed) or reason (failed); `null` while the task is still running/queued. */
	resultSnippet: union([str(), nul()]),
	createdAt: str(),
	/** Whether THIS session delegated the task (its board profile created it). */
	isMine: bool(),
});
export type ProjectTaskRow = Static<typeof ProjectTaskRowSchema>;

/** The live, project-scoped board the pane shows: the resolved channel, the project name (or `null`), and its tasks. */
export const ProjectTasksResultSchema = obj({
	/** The exact channel the tasks were listed from (`<channel>/<project-slug>` in per-project mode, else the fallback). */
	channel: str(),
	/** The session's resolved Roam project name, `null` for a scratch session or in flat mode. */
	project: union([str(), nul()]),
	tasks: arr(ProjectTaskRowSchema),
});
export type ProjectTasksResult = Static<typeof ProjectTasksResultSchema>;

/**
 * A second, READ-ONLY remote scoped to one session: the live, project-scoped board the Board pane shows, pushed
 * reactively. Its single state member `board` is the same `ProjectTasksResult` `listProjectTasks` returns; the server
 * follows an in-memory snapshot that the deliver-back reconcile loop refreshes for every currently-viewed channel
 * (and on each doorbell event), so the pane re-renders the instant the snapshot changes — no web-side poll timer.
 * Kept separate from `BoardService` so the write surface and the read-only live view have separate admission. The
 * pane also still holds `BoardService` (to keep the preference -> store sync alive and as a poll FALLBACK when this
 * reactive member is not ready). Owner-only, like `BoardService`.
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
	boardUrl: str(),
	channel: str(),
	/** Tasks delegated and still awaiting their result. */
	tracked: int({ min: 0 }),
	/** Tasks whose result has been delivered back to its origin session. */
	delivered: int({ min: 0 }),
	/** Tasks whose result has been saved as a durable Roam document. */
	documents: int({ min: 0 }),
	/** The last deliver-back loop error, if any (for surfacing a misconfiguration); `null` when healthy. */
	lastError: union([str(), nul()]),
});
export type Status = Static<typeof StatusSchema>;

/**
 * The server service. The worker calls it to delegate/list/get/claim/complete/fail; the deliver-back loop and the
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
				needs: opt(arr(str({ max: 100 }))),
				labels: opt(map(str())),
			}),
			DelegateResultSchema,
		),
		listBots: method(obj({}), obj({ bots: arr(BotListingSchema) })),
		listTasks: method(obj({ filter: opt(str({ max: 50 })) }), obj({ tasks: arr(TaskSummarySchema) })),
		getTask: method(obj({ id: str({ min: 1, max: 100 }) }), TaskDetailSchema),
		claimTask: method(obj({ id: str({ min: 1, max: 100 }) }), ClaimResultSchema),
		completeTask: method(
			obj({ id: str({ min: 1, max: 100 }), result: opt(str({ max: 20_000 })) }),
			WriteResultSchema,
		),
		failTask: method(obj({ id: str({ min: 1, max: 100 }), reason: str({ min: 1, max: 2000 }) }), WriteResultSchema),
		/**
		 * Posts a follow-up reply on a task THIS session delegated, as the session's board profile, then re-wakes its bot
		 * (fail-open) and re-opens the task for deliver-back so the bot's follow-up answer is forwarded back in-session.
		 * The worker passes its own `session`; a worker may only reply to a task it delegated (looked up in the store).
		 */
		replyToTask: method(
			obj({ session: SessionId, taskId: str({ min: 1, max: 100 }), text: str({ min: 1, max: 20_000 }) }),
			ReplyTaskResultSchema,
		),
		/**
		 * The live, project-scoped board for `session`: resolves the session's project channel (the same routing
		 * `delegate` uses), lists that channel's tasks (every state) over the board, and maps them to slim rows. A
		 * read-only, on-demand read the Board pane polls; it adds no background poller. Fail-open callers treat an error
		 * as a transient board-unreachable (the pane shows a quiet notice and keeps polling).
		 */
		listProjectTasks: method(obj({ session: SessionId }), ProjectTasksResultSchema),
		status: method(obj({}), StatusSchema),
	},
});
