// Server facet for `viperfx.board`. It owns every board interaction (the Pi server cannot call MCP but can make plain
// HTTP): the `BoardService` the session worker calls (delegate / list / get / claim / complete / fail), the one-way
// owner-preference -> store sync, and the durable deliver-back loop.
//
// Deliver-back: when a task this plugin delegated reaches a terminal state, its result is pushed into the ORIGIN Roam
// session (the one that delegated it) via `SessionControl.send` as this plugin — the same hand-off `viperfx.dreamwiki`
// uses. The board task -> origin session map lives in the store (written at delegate time). The loop long-polls the
// board doorbell (`GET /me/inbox/events?wait`) as a low-latency wake signal and reconciles every cycle regardless, so
// a completion is delivered even when the doorbell never fires for a profile-owned task. Everything fails open: any
// error is logged quietly, recorded for status, and retried on the next cycle.

import { join } from "node:path";
import {
	allow,
	BACKGROUND_CONTEXT,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	type FollowObserver,
	forbidden,
	type Host,
	type JsonValue,
	type PiRoamPrincipal,
	type SessionId,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { DocumentKind } from "@earendil-works/pi-roam/v1/markdown-documents";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	admitOwner,
	Http,
	type HttpResponse,
	makeThing,
	ServerRuntime,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import {
	BoardPreference,
	BoardService,
	type DelegateResult,
	DOORBELL_WAIT_SECONDS,
	ProjectBoard,
	type ProjectTasksResult,
	REQUEST_TIMEOUT_MS,
	type ReplyTaskResult,
	type Status,
	type TaskDetail,
	type TaskSummary,
} from "./contract.ts";
import { boardPlugin } from "./plugin.ts";
import { findBot, listBots, refuseUnknownBot } from "./src/catalog.ts";
import { resolveChannel } from "./src/channel.ts";
import { BoardClient, type BoardTaskDetail } from "./src/client.ts";
import { reconcileDeliveries, type SendFn } from "./src/deliver.ts";
import { buildResultDoc, resultContentLength, shouldCreateResultDoc } from "./src/doc.ts";
import { callbackUrlFor, mintNonce, type NativeResultBody, processNativeResult } from "./src/native.ts";
import { syncBoardConfig } from "./src/pref-sync.ts";
import { resolveProjectWorkspace, resolveSessionProject, type WorkspaceTree } from "./src/projects.ts";
import { type BoardSubscriber, SnapshotHub } from "./src/snapshots.ts";
import { readOwnerToken, resolveTokenFilePath } from "./src/token.ts";
import { type ProjectTasksResult as ProjectBoardSnapshot, toProjectRow } from "./src/view.ts";
import { wakeBot } from "./src/wake.ts";
import { BoardStore } from "./store.ts";

/** Between failed cycles (and while disabled) the loop sleeps this long before trying again. */
const LOOP_IDLE_MS = 5_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export default defineFacet((host, self) => {
	self.contribute(Preferences, [BoardPreference]);

	let store: BoardStore | undefined;
	let activeDataDir: string | undefined;
	let sharedServerHost: Host<PiRoamPrincipal> | undefined;
	let stopped = false;

	const ensureStore = (dataDir: string): BoardStore => {
		if (!store || activeDataDir !== dataDir) {
			store?.close();
			activeDataDir = dataDir;
			store = new BoardStore(join(dataDir, "board", "board.sqlite"));
		}
		return store;
	};

	/** Builds a board client for the current config: API base is `<boardUrl>/api/board`, token read fresh per call. */
	const clientFor = (config: { boardUrl: string; tokenFilePath: string }): BoardClient => {
		const base = `${config.boardUrl.replace(/\/+$/, "")}/api/board`;
		return new BoardClient({
			base,
			token: () =>
				readOwnerToken(
					resolveTokenFilePath({
						apiBase: base,
						tokenFilePath: config.tokenFilePath,
						home: process.env.HOME ?? "",
						configHome: process.env.XDG_CONFIG_HOME,
					}),
				),
		});
	};

	/**
	 * The active Roam project of a delegating session, by walking the live workspace tree as the server (`root`): the
	 * nearest `pi.coding.project` ancestor, else the nearest named ancestor below Pi, else `null`. Mirrors the wiring
	 * `viperfx.dreamwiki` uses (a session's id is its workspace's id). Fail-open: any failure resolves to `null`, so
	 * the task falls back to the flat channel and the delegate is never dropped.
	 */
	/** A live workspace-tree reader over a root context (`Workspace.info`), shared by the project resolvers below. */
	const treeFor = (ctx: Ctx<PiRoamPrincipal>): WorkspaceTree => ({
		piRoot: async () => (await ctx.get(Things, {})).pi({}, ctx),
		infoOf: async (workspace) => {
			const ref = await ctx.get(Workspace, { workspace: workspace as WorkspaceId });
			try {
				const info = ref.info.value;
				return info
					? { name: info.name, kind: info.kind as string, parent: (info.parent as string | null) ?? null }
					: null;
			} finally {
				ref.release();
			}
		},
	});

	const resolveProject = async (session: string): Promise<string | null> => {
		if (!sharedServerHost) return null;
		try {
			return await sharedServerHost.root((ctx) => resolveSessionProject(session, treeFor(ctx)), BACKGROUND_CONTEXT);
		} catch {
			return null;
		}
	};

	/**
	 * Turns a completed task's result into a durable Roam Markdown document and answers its id. Runs as the server
	 * (`root`): it resolves the session's project workspace (so the document lands in the project, accumulating as an
	 * artifact) — falling back to the session's own workspace when there is no project — builds the document body, and
	 * creates it with `makeThing` as this plugin (the agents get no row on it; the owner sees it where it lives). The
	 * injected `docs.create` seam; any throw is caught by `maybeCreateDoc` and retried next pass.
	 */
	const createResultDoc = async (
		task: { readonly taskId: string; readonly session: string; readonly bot: string | null; readonly text: string },
		detail: BoardTaskDetail,
	): Promise<string> => {
		if (!sharedServerHost) throw new Error("viperfx.board: server host not ready");
		const config = activeDataDir ? ensureStore(activeDataDir).config() : undefined;
		if (!config) throw new Error("viperfx.board: store not ready");
		const completedAtIso = new Date().toISOString();
		return await sharedServerHost.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const tree = treeFor(ctx);
			const projectWs = await resolveProjectWorkspace(task.session, tree);
			const project = await resolveSessionProject(task.session, tree);
			const channel = detail.channel || config.channel;
			const { title, markdown } = buildResultDoc({
				task,
				detail,
				project,
				channel,
				boardWebUrl: config.boardWebUrl,
				completedAtIso,
			});
			const workspace = (projectWs ?? task.session) as WorkspaceId;
			const { thing } = await makeThing(
				things,
				DocumentKind,
				{ workspace, name: title, input: { markdown }, by: { kind: "plugin", plugin: boardPlugin.name } },
				ctx,
			);
			return thing as unknown as string;
		}, BACKGROUND_CONTEXT);
	};

	/** Delivers a board result into the origin session's agent as this plugin. Runs as the server (`root`). */
	const send: SendFn = async ({ session, text, requestId }) => {
		if (!sharedServerHost) throw new Error("viperfx.board: server host not ready");
		await sharedServerHost.root(
			async (ctx) =>
				(await ctx.get(SessionControl, { session: session as SessionId })).send(
					{
						text,
						author: { kind: "plugin", plugin: boardPlugin.name, name: "Board" },
						requestId,
						whenBusy: "followUp",
					},
					ctx,
				),
			BACKGROUND_CONTEXT,
		);
	};

	/**
	 * Saves a natively-returned result as a durable Roam document, reusing the board deliver-back path's doc machinery:
	 * synthesize a terminal `BoardTaskDetail` from the callback payload, gate it (feature on, long enough, no doc yet),
	 * then build + record it. Strictly fail-open and idempotent (the store's `docIdFor` is the key); a failure flags the
	 * task so the still-running deliver-back loop retries it on its next pass. Mirrors `maybeCreateDoc` in `src/deliver.ts`.
	 */
	const maybeCreateNativeResultDoc = async (
		s: BoardStore,
		taskId: string,
		tracked: {
			readonly session: string;
			readonly bot: string | null;
			readonly text: string;
			readonly channel: string;
		},
		state: "completed" | "failed",
		resultText: string,
	): Promise<void> => {
		const config = s.config();
		const detail: BoardTaskDetail = {
			id: taskId,
			channel: tracked.channel,
			text: tracked.text,
			thread: taskId,
			labels: tracked.bot ? { bot: tracked.bot } : {},
			createdAt: new Date().toISOString(),
			state,
			result: state === "completed" ? resultText : null,
			reason: state === "failed" ? resultText : null,
			epoch: 0,
			claimUntil: null,
			creator: "",
			replies: [],
		};
		if (
			!shouldCreateResultDoc({
				state: detail.state,
				resultLength: resultContentLength(detail),
				enabled: config.resultsAsDocuments,
				minResultChars: config.minResultChars,
				hasDoc: s.docIdFor(taskId) !== null,
			})
		) {
			return;
		}
		try {
			const docId = await createResultDoc(
				{ taskId, session: tracked.session, bot: tracked.bot, text: tracked.text },
				detail,
			);
			s.recordDoc(taskId, docId);
		} catch {
			try {
				s.setDocPending(taskId);
			} catch {
				/* a store hiccup here is harmless: the deliver-back loop retries while the task stays tracked */
			}
		}
	};

	/**
	 * The two `crossSite` (anonymous, webhook-admitting) routes on Pi's HTTP front, mounted for the plugin's life:
	 *   - `GET /x/viperfx.board/ping` — a tiny unauthenticated 200, purely to validate the grokbot→forge:443 ACL and that
	 *     crossSite routing works; carries no secret and reads nothing.
	 *   - `POST /x/viperfx.board/result/:taskId` — the native result callback (Design A). Reads `{ nonce, result | error }`,
	 *     validates the single-use nonce issued for that tracked task, and — only on a valid, unused nonce — delivers the
	 *     result into the ORIGIN session via the EXISTING `send` path (idempotent `board-result-<id>`, so it never
	 *     double-posts with the board deliver-back loop), then consumes the nonce and saves the durable doc. A bad/used
	 *     nonce or unknown task delivers nothing and answers a neutral 4xx (401/404). OFF by default: when `nativeCallback`
	 *     is not enabled the route answers 404, so behaviour is unchanged until the owner opts in.
	 */
	const handlePing = async (): Promise<HttpResponse> => ({ kind: "json", value: { ok: true } });

	const handleResult = async (request: {
		readonly params: Readonly<Record<string, string>>;
		json: (limit?: number) => Promise<unknown>;
	}): Promise<HttpResponse> => {
		const s = activeDataDir ? ensureStore(activeDataDir) : undefined;
		const config = s?.config();
		// Off by default (or board disabled): the route is mounted but offers nothing — neutral 404, no store read.
		if (!s || !config || !config.enabled || !config.nativeCallback) return { kind: "error", status: 404 };
		const taskId = request.params.taskId ?? "";
		let body: unknown;
		try {
			body = await request.json(8192);
		} catch {
			return { kind: "error", status: 400 };
		}
		const tracked = s.nativeTaskById(taskId);
		// Decide + deliver + consume over the store/deliver seams. A thrown `send` leaves the nonce unconsumed and nothing
		// delivered, so the error surfaces as a 5xx and the bot may retry (the still-running board deliver-back loop
		// backstops a board-completed task). Single-use + idempotent (reused `board-result-<id>`) live in the orchestrator.
		const outcome = await processNativeResult({
			taskId,
			body: (body ?? {}) as NativeResultBody,
			deps: {
				lookup: () => tracked,
				send,
				consume: (id) => s.consumeNativeNonce(id),
				markDelivered: (id) => s.markDelivered(id, Date.now()),
			},
		});
		if (outcome.status !== 200) return { kind: "error", status: outcome.status };
		// Save the durable result document (fail-open, gated, idempotent), mirroring the board deliver-back path.
		if (tracked && outcome.state && outcome.resultText !== undefined) {
			await maybeCreateNativeResultDoc(s, taskId, tracked, outcome.state, outcome.resultText);
		}
		return { kind: "json", value: { ok: true } };
	};

	self.contribute(Http, {
		routes: {
			"GET /x/viperfx.board/ping": { crossSite: true, handler: handlePing },
			"POST /x/viperfx.board/result/:taskId": { crossSite: true, handler: handleResult },
		},
	});

	// The live Board panes and the channels they watch. Shared for the plugin's life by the ProjectBoard serve handler
	// (adds/removes a subscriber per open pane) and the reconcile loop (pushes a fresh snapshot per viewed channel).
	const hub = new SnapshotHub();

	/** The board profile a session delegates under (`<prefix>/<session>`); the bare prefix when no session is given. */
	const profileFor = (s: BoardStore, session?: string): string => {
		const prefix = s.config().profilePrefix || "pi";
		return session ? `${prefix}/${session}` : prefix;
	};

	/** The project channel (and resolved project name) a session's board lives in — the same routing `delegate` uses. */
	const resolveSessionChannel = async (
		s: BoardStore,
		session: string,
	): Promise<{ channel: string; project: string | null }> => {
		const config = s.config();
		const project = config.channelMode === "flat" ? null : await resolveProject(session);
		const channel = resolveChannel({
			mode: config.channelMode === "flat" ? "flat" : "project",
			channel: config.channel,
			fallbackChannel: config.fallbackChannel || config.channel,
			project,
		});
		return { channel, project };
	};

	/** Reads a session's project board now: resolve its channel, list that channel (every state), map to slim rows. */
	const fetchProjectBoard = async (s: BoardStore, session: string): Promise<ProjectTasksResult> => {
		const { channel, project } = await resolveSessionChannel(s, session);
		const client = clientFor(s.config());
		const tasks = await client.listTasks({ channel, state: "all", timeoutMs: REQUEST_TIMEOUT_MS });
		const myProfile = profileFor(s, session);
		return { channel, project, tasks: tasks.map((task) => toProjectRow(task, myProfile)) };
	};

	/** Pushes `snapshot` to a pane's `follow` member by replacing its whole value (Chord's `[["r", value]]`). */
	const advanceWith = (observer: FollowObserver<unknown>, snapshot: ProjectBoardSnapshot): void => {
		// A whole-value replace op; the snapshot is plain JSON data (see `ProjectTasksResultSchema`).
		const ops = [["r", snapshot as unknown as JsonValue]] as const;
		observer.advance({ kind: "value", value: snapshot, ops, retired: false }, BACKGROUND_CONTEXT);
	};

	/** Lists one viewed channel once and pushes the fresh snapshot to each pane on it (per-session `isMine`). */
	const refreshChannel = async (client: BoardClient, channel: string): Promise<void> => {
		if (hub.subscribersOf(channel).length === 0) return;
		const tasks = await client.listTasks({ channel, state: "all", timeoutMs: REQUEST_TIMEOUT_MS });
		hub.publish(channel, (sub) => ({
			channel,
			project: sub.project,
			tasks: tasks.map((task) => toProjectRow(task, sub.profile)),
		}));
	};

	/**
	 * Refreshes the snapshot of every currently-viewed channel and pushes the changes to its panes. Runs inside the
	 * reconcile loop (no second poller); a no-op when no pane is open. Fail-open per channel: a broken channel keeps its
	 * last snapshot and is retried next cycle (or on the next doorbell event).
	 */
	const refreshSnapshots = async (client: BoardClient): Promise<void> => {
		for (const channel of hub.viewedChannels()) {
			try {
				await refreshChannel(client, channel);
			} catch {
				/* fail-open: keep the last snapshot; the next cycle (or doorbell event) retries this channel */
			}
		}
	};

	/**
	 * One reconcile pass: deliver back every tracked task that has reached a terminal state, and — when reply
	 * forwarding is enabled — forward any new worker/other replies on still-running tasks into their origin sessions.
	 */
	const reconcile = async (client: BoardClient, s: BoardStore): Promise<void> => {
		const tracked = s.undeliveredTasks();
		if (tracked.length === 0) return;
		const config = s.config();
		const { delivered, forwarded } = await reconcileDeliveries({
			tracked,
			fetchDetail: (id) => client.getTask(id, { timeoutMs: REQUEST_TIMEOUT_MS }),
			send,
			markDelivered: (id) => s.markDelivered(id, Date.now()),
			forwardReplies: config.forwardReplies,
			forwardedReplyIds: (id) => s.forwardedReplyIds(id),
			markReplyForwarded: (id, replyId) => s.markReplyForwarded(id, replyId, Date.now()),
			markRepliesHandled: (id, ids) => s.markRepliesForwarded(id, ids, Date.now()),
			// Save a completed task's result as a durable Roam document (fail-open, idempotent); gated by the owner pref.
			docs: {
				enabled: config.resultsAsDocuments,
				minResultChars: config.minResultChars,
				hasDoc: (id) => s.docIdFor(id) !== null,
				create: (task, detail) => createResultDoc(task, detail),
				record: (id, docId) => s.recordDoc(id, docId),
				markPending: (id) => s.setDocPending(id),
			},
		});
		if (delivered.length > 0) {
			console.log(`[viperfx.board] delivered ${delivered.length} board result(s): ${delivered.join(", ")}`);
		}
		if (forwarded > 0) {
			console.log(`[viperfx.board] forwarded ${forwarded} board reply/replies as progress`);
		}
	};

	/**
	 * The durable deliver-back loop: while enabled, reconcile then long-poll the doorbell; while disabled or on error,
	 * idle briefly. Started in `open`, stopped in `close`.
	 */
	const runLoop = async (): Promise<void> => {
		while (!stopped) {
			const s = activeDataDir ? ensureStore(activeDataDir) : undefined;
			const config = s?.config();
			if (!s || !config || !config.enabled) {
				await sleep(LOOP_IDLE_MS);
				continue;
			}
			try {
				const client = clientFor(config);
				await reconcile(client, s);
				// Reuse the same cadence to refresh the live Board panes' snapshots (viewed channels only; a no-op when none).
				await refreshSnapshots(client);
				s.setLastError(null);
				const page = await client.inboxEvents({ after: s.cursor(), waitSeconds: DOORBELL_WAIT_SECONDS });
				if (page.cursor) s.setCursor(page.cursor);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				s.setLastError(message);
				console.warn(`[viperfx.board] deliver-back loop: ${message}`);
				await sleep(LOOP_IDLE_MS);
			}
		}
	};

	// Open the store and start the loop once the server runtime is live.
	contribute(host, boardPlugin.id("runtime"), (depSelf) => {
		const runtime = depSelf.registry(ServerRuntime);
		depSelf.open(
			async () => {
				sharedServerHost = runtime.value.host;
				ensureStore(runtime.value.dataDir);
				stopped = false;
				void runLoop();
				return null;
			},
			async () => {
				stopped = true;
				store?.close();
				store = undefined;
				activeDataDir = undefined;
			},
		);
	});

	host.serve(
		BoardService,
		(_params, principal, _admitted, svcSelf) => {
			const runtime = svcSelf.registry(ServerRuntime);
			const isPerson = principal?.kind === "person";
			const configPref = isPerson ? svcSelf.get(MyPreferences, { key: BoardPreference.name }) : undefined;
			const openStore = () => ensureStore(runtime.value.dataDir);

			// One-way sync: persist the owner's config into the store so the principal-less deliver-back loop reads it.
			if (configPref) {
				svcSelf.on(configPref.current, ({ value }) => {
					syncBoardConfig(openStore(), readPreferenceValue(BoardPreference, value));
				});
			}

			const requireEnabled = (s: BoardStore) => {
				if (!s.config().enabled) {
					throw forbidden("viperfx.board: board integration is off (enable it in Preferences → Board).");
				}
			};

			const toSummary = (t: {
				id: string;
				text: string;
				state: string;
				labels: Readonly<Record<string, string>>;
				createdAt: string;
			}): TaskSummary => ({
				id: t.id,
				text: t.text,
				state: t.state,
				bot: t.labels.bot ?? null,
				labels: { ...t.labels },
				createdAt: t.createdAt,
			});

			const botsFor = (config: { grokBotDir: string; catalogFile: string }) =>
				listBots({
					grokBotDir: config.grokBotDir,
					catalogFile: config.catalogFile,
					home: process.env.HOME ?? "",
				});

			return {
				listBots: async () => {
					const s = openStore();
					requireEnabled(s);
					return { bots: botsFor(s.config()) };
				},

				delegate: async ({ session, task, bot, needs, labels }, ctx): Promise<DelegateResult> => {
					if (ctx.principal?.kind === "worker" && ctx.principal.session !== session) {
						throw forbidden("viperfx.board: a worker may only delegate for its own session");
					}
					const s = openStore();
					requireEnabled(s);
					const config = s.config();
					// When a bot is named, refuse (without creating a task) if it is unknown: no catalog entry AND no
					// webhook `.env`. Returned as a non-throwing error result listing the known slugs so the caller can
					// pick one or call `list_bots`. A known-but-unwired bot still posts (woke:false), unchanged.
					let taskHint: string | undefined;
					if (bot) {
						const listing = botsFor(config);
						const entry = findBot(listing, bot);
						if (!entry) {
							const { error, knownBots } = refuseUnknownBot(bot, listing);
							return {
								taskId: "",
								state: "",
								channel: config.channel,
								bot,
								tracked: false,
								woke: false,
								error,
								knownBots,
							};
						}
						if (entry.taskHint) taskHint = entry.taskHint;
					}
					const client = clientFor(config);
					const mergedLabels: Record<string, string> = { ...(labels ?? {}) };
					if (bot) mergedLabels.bot = bot;
					// Route to a per-project sub-channel `<channel>/<project-slug>` (default), else the flat fallback.
					// Resolution is fail-open (resolveProject returns null on any error), so a delegate is never dropped.
					// Bots are unaffected: they list the `work/` subtree, so `work/<project>` tasks stay claimable by
					// `bot=` label, and deliver-back tracks by task id (channel-agnostic).
					const project = config.channelMode === "flat" ? null : await resolveProject(session);
					const channel = resolveChannel({
						mode: config.channelMode === "flat" ? "flat" : "project",
						channel: config.channel,
						fallbackChannel: config.fallbackChannel || config.channel,
						project,
					});
					const created = await client.createTask({
						channel,
						text: task,
						labels: mergedLabels,
						...(needs && needs.length > 0 ? { needs } : {}),
						profile: profileFor(s, session),
						timeoutMs: REQUEST_TIMEOUT_MS,
					});
					s.trackTask({
						taskId: created.id,
						session,
						bot: bot ?? null,
						text: task,
						channel,
						nowMs: Date.now(),
					});
					// Fire-and-wait the wake AFTER the task is on the board and tracked. Strictly fail-open: `wakeBot`
					// never throws and returns false on any failure (no config, missing keys, non-2xx, timeout). The
					// webhook URL/key are read on the machine and never logged or returned.
					// When the native callback is on, mint a single-use nonce for this task, persist it, and carry it (with the
					// callback URL) in the wake body so the bot can POST its result straight back to Pi. Off by default: no nonce is
					// issued and the wake body is unchanged. The board post + deliver-back loop run regardless (additive).
					let nativeWake: { readonly callbackUrl: string; readonly nonce: string } | undefined;
					if (config.nativeCallback && config.wakeBots && bot) {
						const nonce = mintNonce();
						s.setNativeNonce(created.id, nonce);
						nativeWake = { callbackUrl: callbackUrlFor(config.callbackBaseUrl, created.id), nonce };
					}
					const woke =
						config.wakeBots && bot
							? await wakeBot({
									bot,
									taskId: created.id,
									task,
									baseDir: config.grokBotDir,
									home: process.env.HOME ?? "",
									...(nativeWake ? { callbackUrl: nativeWake.callbackUrl, nonce: nativeWake.nonce } : {}),
								})
							: false;
					return {
						taskId: created.id,
						state: created.state,
						channel,
						bot: bot ?? null,
						tracked: true,
						woke,
						...(taskHint !== undefined ? { taskHint } : {}),
					};
				},

				listTasks: async ({ filter }) => {
					const s = openStore();
					requireEnabled(s);
					const config = s.config();
					const client = clientFor(config);
					// In per-project mode, delegated tasks live in `<channel>/<project>` sub-channels, so list the whole
					// `<channel>/` subtree (trailing slash) to still surface them; in flat mode, list the channel exactly.
					const listChannel =
						config.channelMode === "flat" ? config.channel : `${config.channel.replace(/\/+$/, "")}/`;
					const tasks = await client.listTasks({
						channel: listChannel,
						state: filter?.trim() ? filter.trim() : "open",
						timeoutMs: REQUEST_TIMEOUT_MS,
					});
					return { tasks: tasks.map(toSummary) };
				},

				getTask: async ({ id }): Promise<TaskDetail> => {
					const s = openStore();
					requireEnabled(s);
					const client = clientFor(s.config());
					const detail = await client.getTask(id, { timeoutMs: REQUEST_TIMEOUT_MS });
					return {
						...toSummary(detail),
						result: detail.result,
						reason: detail.reason,
						replies: detail.replies.map((r) => ({
							id: r.id,
							text: r.text,
							author: r.author,
							createdAt: r.createdAt,
						})),
					};
				},

				claimTask: async ({ id }, ctx) => {
					const s = openStore();
					requireEnabled(s);
					const client = clientFor(s.config());
					const session = ctx.principal?.kind === "worker" ? ctx.principal.session : undefined;
					const claim = await client.claimTask(id, {
						profile: profileFor(s, session),
						timeoutMs: REQUEST_TIMEOUT_MS,
					});
					s.saveClaim(id, claim);
					return { taskId: id, state: "claimed", until: claim.until };
				},

				completeTask: async ({ id, result }, ctx) => {
					const s = openStore();
					requireEnabled(s);
					const claim = s.getClaim(id);
					if (!claim) throw forbidden(`viperfx.board: no claim held for task ${id} (claim it first)`);
					const session = ctx.principal?.kind === "worker" ? ctx.principal.session : undefined;
					const client = clientFor(s.config());
					await client.completeTask(id, {
						epoch: claim.epoch,
						token: claim.token,
						...(result !== undefined ? { result } : {}),
						profile: profileFor(s, session),
					});
					return { taskId: id, state: "completed" };
				},

				failTask: async ({ id, reason }, ctx) => {
					const s = openStore();
					requireEnabled(s);
					const claim = s.getClaim(id);
					if (!claim) throw forbidden(`viperfx.board: no claim held for task ${id} (claim it first)`);
					const session = ctx.principal?.kind === "worker" ? ctx.principal.session : undefined;
					const client = clientFor(s.config());
					await client.failTask(id, {
						epoch: claim.epoch,
						token: claim.token,
						reason,
						profile: profileFor(s, session),
					});
					return { taskId: id, state: "failed" };
				},

				replyToTask: async ({ session, taskId, text }, ctx): Promise<ReplyTaskResult> => {
					if (ctx.principal?.kind === "worker" && ctx.principal.session !== session) {
						throw forbidden("viperfx.board: a worker may only reply to a task for its own session");
					}
					const s = openStore();
					requireEnabled(s);
					// Ownership guard: only reply to a task THIS session delegated (tracked with session == caller). Keeps a
					// worker from replying on another session's thread and bounds replies to tasks the session can see.
					const tracked = s.trackedTaskById(taskId);
					if (!tracked || tracked.session !== session) {
						throw forbidden(`viperfx.board: this session did not delegate task ${taskId} (cannot reply to it)`);
					}
					const config = s.config();
					const client = clientFor(config);
					// Post the reply on the task's thread as the session's profile. A failed post surfaces as an error (the
					// reply genuinely did not happen); the re-wake and re-open below are strictly fail-open.
					await client.replyToTask(taskId, {
						text,
						profile: profileFor(s, session),
						timeoutMs: REQUEST_TIMEOUT_MS,
					});
					// Re-open deliver-back tracking so the loop resumes forwarding the bot's follow-up reply for this task,
					// even if it already reached a terminal state and was delivered. The forwarded-reply dedup set is untouched,
					// so only the bot's NEW reply forwards. Fail-open: a store hiccup never fails the already-posted reply.
					try {
						s.reopenTask(taskId);
					} catch {
						/* fail-open: the reply is posted; deliver-back retries next cycle for non-terminal tasks regardless */
					}
					// Re-wake the task's bot so it reads the follow-up. Strictly fail-open (never throws, false on any failure).
					// When native callback is on, issue a FRESH single-use nonce for the follow-up (the prior one may be consumed)
					// and carry it in the re-wake body so the bot can return its follow-up result natively too.
					const bot = tracked.bot;
					let nativeWake: { readonly callbackUrl: string; readonly nonce: string } | undefined;
					if (config.nativeCallback && config.wakeBots && bot) {
						const nonce = mintNonce();
						s.setNativeNonce(taskId, nonce);
						nativeWake = { callbackUrl: callbackUrlFor(config.callbackBaseUrl, taskId), nonce };
					}
					const woke =
						config.wakeBots && bot
							? await wakeBot({
									bot,
									taskId,
									task: text,
									baseDir: config.grokBotDir,
									home: process.env.HOME ?? "",
									...(nativeWake ? { callbackUrl: nativeWake.callbackUrl, nonce: nativeWake.nonce } : {}),
								})
							: false;
					return { taskId, posted: true, woke };
				},

				listProjectTasks: async ({ session }): Promise<ProjectTasksResult> => {
					const s = openStore();
					requireEnabled(s);
					// The project-scoped channel the session's tasks live in — the same routing `delegate` uses, so the pane
					// shows exactly what this project delegated. Fail-open: resolveProject returns null on any error, so the
					// view falls back to the flat/fallback channel rather than failing. The poll FALLBACK path for the pane.
					return fetchProjectBoard(s, session);
				},

				status: async (): Promise<Status> => {
					const s = openStore();
					const config = s.config();
					return {
						enabled: config.enabled,
						boardUrl: config.boardUrl,
						channel: config.channel,
						tracked: s.trackedCount(),
						delivered: s.deliveredCount(),
						documents: s.docCount(),
						lastError: s.lastError(),
					};
				},
			};
		},
		{
			// Workers and servers may use the board tools; persons only as the machine owner (for status + the pref sync).
			admit: (params, principal, admitSelf) => {
				if (principal?.kind === "worker" || principal?.kind === "server") return constant(allow({}));
				if (principal === undefined) return constant(deny("viperfx.board: authentication required"));
				return admitOwner(params, principal, admitSelf);
			},
		},
	);

	// The read-only, reactively-pushed project board the pane subscribes to. One object per session (Chord dedups by
	// params), so one `hub` subscriber per open pane. The `board` member FOLLOWS an in-memory snapshot the reconcile
	// loop refreshes for every viewed channel; the pane re-renders the instant it changes, with no web-side poll timer.
	host.serve(
		ProjectBoard,
		({ session }, _principal, _admitted, svcSelf) => {
			const runtime = svcSelf.registry(ServerRuntime);
			const openStore = () => ensureStore(runtime.value.dataDir);
			const board = svcSelf.follow(async (observer) => {
				const s = openStore();
				// Gated off: the pane shows "disabled" and never reads this; publish an empty value and DON'T subscribe, so
				// the loop polls nothing. The web holds this remote only while enabled, so enabling re-activates the follow.
				if (!s.config().enabled) {
					return { value: { channel: "", project: null, tasks: [] } as ProjectTasksResult, detach: () => {} };
				}
				// Read an initial snapshot inline so the pane paints at once; fail-open to the resolved channel + empty tasks
				// (the pane's poll fallback then covers it until the next reconcile pass fills the snapshot).
				let initial: ProjectTasksResult;
				try {
					initial = await fetchProjectBoard(s, session);
				} catch {
					const { channel, project } = await resolveSessionChannel(s, session);
					initial = { channel, project, tasks: [] };
				}
				const subscriber: BoardSubscriber = {
					session,
					channel: initial.channel,
					project: initial.project,
					profile: profileFor(s, session),
					last: initial,
					notify: (snapshot) => advanceWith(observer, snapshot),
				};
				const unsubscribe = hub.add(subscriber);
				return { value: initial, detach: unsubscribe };
			});
			return { board };
		},
		{
			// Owner-only, as `BoardService`: the live view reads the owner's board with the owner token.
			admit: (params, principal, admitSelf) => {
				if (principal?.kind === "worker" || principal?.kind === "server") return constant(allow({}));
				if (principal === undefined) return constant(deny("viperfx.board: authentication required"));
				return admitOwner(params, principal, admitSelf);
			},
		},
	);
});
