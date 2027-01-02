// Server facet for `viperfx.board` (native-only). The plugin's own SQLite store is the SOLE task store — there is no
// external board. It owns: the `BoardService` the session worker calls (delegate / reply / list / get / status); the
// one-way owner-preference -> store sync; the two `crossSite` routes on Pi's HTTP front (`/ping` and the native result
// callback `/result/:taskId`); and the reactive Board-pane snapshots.
//
// Flow: `delegate` mints a local task id + a single-use nonce, stores the task, and wakes the target bot (the bot's
// webhook) with the task text + callback URL + nonce in the body. The bot POSTs its result to `/result/:taskId`; the
// handler validates the nonce and delivers the result into the ORIGIN session via `SessionControl.send`, records the
// outcome, saves a durable result document, and pushes a fresh pane snapshot. Delivery is PUSH-ONLY: if a bot never
// POSTs, the task stays `pending` (surfaced in the pane). Everything fails open.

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
	type DelegateWaitResult,
	ProjectBoard,
	type ProjectTasksResult,
	type ReplyTaskResult,
	type Status,
	type TaskDetail,
	type TaskSummary,
} from "./contract.ts";
import { boardPlugin } from "./plugin.ts";
import { listBots } from "./src/catalog.ts";
import { resolveChannel } from "./src/channel.ts";
import { runDelegate } from "./src/delegate.ts";
import { buildResultDoc, shouldCreateResultDoc } from "./src/doc.ts";
import { callbackUrlFor, mintNonce, type NativeResultBody, processNativeResult } from "./src/native.ts";
import { buildPingNote, buildPingTask } from "./src/ping.ts";
import { syncBoardConfig } from "./src/pref-sync.ts";
import { resolveProjectWorkspace, resolveSessionProject, type WorkspaceTree } from "./src/projects.ts";
import { runReply } from "./src/reply.ts";
import { type BoardSubscriber, SnapshotHub } from "./src/snapshots.ts";
import { type ProjectTasksResult as ProjectBoardSnapshot, toProjectRow } from "./src/view.ts";
import { buildRefusalResult, buildWaitResult, resolveWaitTimeoutMs, WaiterRegistry } from "./src/wait.ts";
import { wakeBot } from "./src/wake.ts";
import { SWEEP_INTERVAL_MS, sweepTimeouts, timeoutMsOf, timeoutReason } from "./src/watchdog.ts";
import { BoardStore, type TerminalOutcome } from "./store.ts";

export default defineFacet((host, self) => {
	self.contribute(Preferences, [BoardPreference]);

	let store: BoardStore | undefined;
	let activeDataDir: string | undefined;
	let sharedServerHost: Host<PiRoamPrincipal> | undefined;

	const ensureStore = (dataDir: string): BoardStore => {
		if (!store || activeDataDir !== dataDir) {
			store?.close();
			activeDataDir = dataDir;
			store = new BoardStore(join(dataDir, "board", "board.sqlite"));
		}
		return store;
	};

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

	/** The project channel (label) a session's tasks are grouped under — the same routing `delegate` uses. */
	const resolveSessionChannel = async (
		s: BoardStore,
		session: string,
	): Promise<{ channel: string; project: string | null }> => {
		const config = s.config();
		const project = config.channelMode === "flat" ? null : await resolveProject(session);
		const channel = resolveChannel({
			mode: config.channelMode === "flat" ? "flat" : "project",
			channel: config.fallbackChannel,
			fallbackChannel: config.fallbackChannel,
			project,
		});
		return { channel, project };
	};

	/** Reads a session's project board from the store: resolve its channel, list that channel's tasks, map to slim rows. */
	const fetchProjectBoard = async (s: BoardStore, session: string): Promise<ProjectTasksResult> => {
		const { channel, project } = await resolveSessionChannel(s, session);
		return { channel, project, tasks: s.tasksInChannel(channel).map((task) => toProjectRow(task, session)) };
	};

	/** Delivers a result into the origin session's agent as this plugin. Runs as the server (`root`). */
	const send = async (args: { session: string; text: string; requestId: string }): Promise<void> => {
		if (!sharedServerHost) throw new Error("viperfx.board: server host not ready");
		await sharedServerHost.root(
			async (ctx) =>
				(await ctx.get(SessionControl, { session: args.session as SessionId })).send(
					{
						text: args.text,
						author: { kind: "plugin", plugin: boardPlugin.name, name: "Board" },
						requestId: args.requestId,
						whenBusy: "followUp",
					},
					ctx,
				),
			BACKGROUND_CONTEXT,
		);
	};

	/**
	 * Turns a completed task's result into a durable Roam Markdown document and answers its id. Runs as the server
	 * (`root`): it resolves the session's project workspace (so the document lands in the project) — falling back to the
	 * session's own workspace — builds the body, and creates it with `makeThing` as this plugin.
	 */
	const createResultDoc = async (
		task: { readonly taskId: string; readonly session: string; readonly bot: string | null; readonly text: string },
		resultText: string,
		channel: string,
	): Promise<{ docId: string; workspace: string }> => {
		if (!sharedServerHost) throw new Error("viperfx.board: server host not ready");
		const completedAtIso = new Date().toISOString();
		return await sharedServerHost.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const tree = treeFor(ctx);
			const projectWs = await resolveProjectWorkspace(task.session, tree);
			const project = await resolveSessionProject(task.session, tree);
			const { title, markdown } = buildResultDoc({ task, resultText, project, channel, completedAtIso });
			const workspace = (projectWs ?? task.session) as WorkspaceId;
			const { thing } = await makeThing(
				things,
				DocumentKind,
				{ workspace, name: title, input: { markdown }, by: { kind: "plugin", plugin: boardPlugin.name } },
				ctx,
			);
			return { docId: thing as unknown as string, workspace: workspace as unknown as string };
		}, BACKGROUND_CONTEXT);
	};

	/**
	 * Saves a returned result as a durable Roam document (fail-open, gated, idempotent via the store's `docIdFor`). A
	 * failure is swallowed — the in-session delivery already happened and is the primary record.
	 */
	const maybeCreateResultDoc = async (
		s: BoardStore,
		task: { readonly taskId: string; readonly session: string; readonly bot: string | null; readonly text: string },
		channel: string,
		state: "completed" | "failed",
		resultText: string,
	): Promise<void> => {
		const config = s.config();
		if (
			!shouldCreateResultDoc({
				state,
				resultLength: resultText.trim().length,
				enabled: config.resultsAsDocuments,
				minResultChars: config.minResultChars,
				hasDoc: s.docIdFor(task.taskId) !== null,
			})
		) {
			return;
		}
		try {
			const { docId, workspace } = await createResultDoc(task, resultText, channel);
			s.recordDoc(task.taskId, docId, workspace);
		} catch {
			/* fail-open: the in-session delivery is the primary record; a missing doc is harmless */
		}
	};

	// The live Board panes and the channels they watch. Shared by the ProjectBoard serve handler (adds/removes a
	// subscriber per open pane) and the mutation paths (push a fresh snapshot for a channel whose store changed).
	const hub = new SnapshotHub();

	// In-flight `delegate_and_wait` callers. A waiter (a promise keyed by task id) is registered while a synchronous
	// delegate blocks; the result route resolves it the instant it records that task's outcome, and the watchdog sweep
	// resolves it on a timeout. Event-driven — no busy-polling of the store.
	const waiters = new WaiterRegistry();

	/** Pushes `snapshot` to a pane's `follow` member by replacing its whole value (Chord's `[["r", value]]`). */
	const advanceWith = (observer: FollowObserver<unknown>, snapshot: ProjectBoardSnapshot): void => {
		const ops = [["r", snapshot as unknown as JsonValue]] as const;
		observer.advance({ kind: "value", value: snapshot, ops, retired: false }, BACKGROUND_CONTEXT);
	};

	/** Rebuilds and pushes the snapshot for a channel from the store to each pane watching it (per-session `isMine`). */
	const refreshChannelSnapshot = (s: BoardStore, channel: string): void => {
		if (!channel || hub.subscribersOf(channel).length === 0) return;
		const tasks = s.tasksInChannel(channel);
		hub.publish(channel, (sub) => ({
			channel,
			project: sub.project,
			tasks: tasks.map((task) => toProjectRow(task, sub.session)),
		}));
	};

	// The timeout watchdog: one sweep closes out every pending task that has waited past the configured timeout — mark
	// it timed out, send a clear "no result" notice into the origin session (so a waiting caller un-blocks), and refresh
	// the pane. Idempotent (the store claims each task once) and durable (state lives in the store). Skipped while the
	// board is off or the timeout is 0 (disabled).
	const runSweep = async (): Promise<void> => {
		if (!activeDataDir || !sharedServerHost) return;
		const s = ensureStore(activeDataDir);
		const config = s.config();
		if (!config.enabled) return;
		const timeoutMs = timeoutMsOf(config.taskTimeoutMinutes);
		if (timeoutMs <= 0) return;
		try {
			const result = await sweepTimeouts({
				candidates: s.timeoutCandidates(),
				nowMs: Date.now(),
				timeoutMs,
				deps: {
					recordTimeout: (id, reason, nowMs) => {
						const claimed = s.recordTimeout(id, reason, nowMs);
						// Resolve a blocking `delegate_and_wait` caller promptly when the watchdog times the task out first.
						if (claimed) waiters.resolve(id, { state: "timeout", text: reason });
						return claimed;
					},
					send,
					refresh: (channel) => refreshChannelSnapshot(s, channel),
				},
			});
			if (result.timedOut > 0) {
				console.log(
					`[viperfx.board] watchdog: timed out ${result.timedOut} task(s), delivered ${result.notified} notice(s)`,
				);
			}
		} catch (err) {
			console.log(`[viperfx.board] watchdog sweep failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	};

	const handlePing = async (): Promise<HttpResponse> => ({ kind: "json", value: { ok: true } });

	/**
	 * The native result callback — the SOLE delivery path. Reads `{ nonce, result | error }`, validates the single-use
	 * nonce issued for that tracked task, and on success delivers the result into the ORIGIN session, records the
	 * outcome, saves the durable doc, and pushes a fresh pane snapshot. A bad/used nonce -> 401, an unknown task (or the
	 * board off) -> 404; nothing is delivered and nothing is leaked.
	 */
	const handleResult = async (request: {
		readonly params: Readonly<Record<string, string>>;
		json: (limit?: number) => Promise<unknown>;
	}): Promise<HttpResponse> => {
		const s = activeDataDir ? ensureStore(activeDataDir) : undefined;
		const config = s?.config();
		if (!s || !config || !config.enabled) return { kind: "error", status: 404 };
		const taskId = request.params.taskId ?? "";
		let body: unknown;
		try {
			// Research briefs are legitimately large (10-30 KB+); cap at 1 MiB so a full result posts in one callback
			// rather than being truncated to fit (the single-use nonce allows no second post to "upgrade" it).
			body = await request.json(1_048_576);
		} catch {
			return { kind: "error", status: 400 };
		}
		const tracked = s.nativeTaskById(taskId);
		// For an inline-wait task (`delegate_and_wait`) the inline return is the SOLE delivery: record the outcome and
		// save the doc, but skip the async in-session `send` so a grid agent that has already returned is not re-woken.
		const inlineWait = s.isInlineWait(taskId);
		const outcome = await processNativeResult({
			taskId,
			body: (body ?? {}) as NativeResultBody,
			deps: {
				lookup: () => tracked,
				send: inlineWait ? async () => {} : send,
				consume: (id) => s.consumeNativeNonce(id),
				record: (id, state, text) => s.recordResult(id, state, text, Date.now()),
			},
		});
		if (outcome.status !== 200) return { kind: "error", status: outcome.status };
		if (tracked && outcome.state && outcome.resultText !== undefined) {
			await maybeCreateResultDoc(
				s,
				{ taskId, session: tracked.session, bot: tracked.bot, text: tracked.text },
				tracked.channel,
				outcome.state,
				outcome.resultText,
			);
			refreshChannelSnapshot(s, tracked.channel);
			// Un-block any synchronous `delegate_and_wait` caller the instant the outcome is recorded (no busy-poll).
			waiters.resolve(taskId, { state: outcome.state, text: outcome.resultText });
		}
		return { kind: "json", value: { ok: true } };
	};

	self.contribute(Http, {
		routes: {
			"GET /x/viperfx.board/ping": { crossSite: true, handler: handlePing },
			"POST /x/viperfx.board/result/:taskId": { crossSite: true, handler: handleResult },
		},
	});

	// Open the store once the server runtime is live (so the principal-less result route can read it), and own the
	// timeout-watchdog sweep for the server's lifetime: one sweep at startup (closing out tasks that timed out while Pi
	// was down) plus a periodic one on a fixed cadence. The interval is cleared on teardown.
	let sweepTimer: ReturnType<typeof setInterval> | undefined;
	contribute(host, boardPlugin.id("runtime"), (depSelf) => {
		const runtime = depSelf.registry(ServerRuntime);
		depSelf.open(
			async () => {
				sharedServerHost = runtime.value.host;
				ensureStore(runtime.value.dataDir);
				void runSweep(); // startup re-check: close out anything that timed out while down
				sweepTimer = setInterval(() => void runSweep(), SWEEP_INTERVAL_MS);
				if (typeof sweepTimer.unref === "function") sweepTimer.unref();
				return null;
			},
			async () => {
				if (sweepTimer !== undefined) clearInterval(sweepTimer);
				sweepTimer = undefined;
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

			// One-way sync: persist the owner's config into the store so the principal-less result route reads it.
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

			const botsFor = (config: { grokBotDir: string; catalogFile: string }) =>
				listBots({
					grokBotDir: config.grokBotDir,
					catalogFile: config.catalogFile,
					home: process.env.HOME ?? "",
				});

			/** The fail-open wake seam: wakes a bot's webhook with the task text + callback URL + nonce. */
			const wake =
				(config: { grokBotDir: string }) =>
				(args: { bot: string; taskId: string; task: string; callbackUrl: string; nonce: string }) =>
					wakeBot({
						bot: args.bot,
						taskId: args.taskId,
						task: args.task,
						baseDir: config.grokBotDir,
						home: process.env.HOME ?? "",
						callbackUrl: args.callbackUrl,
						nonce: args.nonce,
					});

			return {
				listBots: async () => {
					const s = openStore();
					requireEnabled(s);
					return { bots: botsFor(s.config()) };
				},

				delegate: async ({ session, task, bot }, ctx): Promise<DelegateResult> => {
					if (ctx.principal?.kind === "worker" && ctx.principal.session !== session) {
						throw forbidden("viperfx.board: a worker may only delegate for its own session");
					}
					const s = openStore();
					requireEnabled(s);
					const config = s.config();
					const result = await runDelegate(
						{ session, task, ...(bot !== undefined ? { bot } : {}) },
						{
							wakeBots: config.wakeBots,
							listBots: () => botsFor(config),
							resolveChannel: async (sess) => (await resolveSessionChannel(s, sess)).channel,
							nextTaskId: () => s.nextTaskId(),
							mintNonce,
							callbackUrlFor: (taskId) => callbackUrlFor(config.callbackBaseUrl, taskId),
							insertTask: (args) => s.insertTask(args),
							wake: wake(config),
							now: () => Date.now(),
						},
					);
					if (result.tracked) refreshChannelSnapshot(s, result.channel);
					return result;
				},

				// The SYNCHRONOUS delegate. It reuses the WHOLE async delegate path (same task row, nonce, channel, wake),
				// marks the task inline-wait, then BLOCKS on a waiter the result route resolves — raced against a timeout —
				// and returns the outcome inline. On timeout it closes the task out through the watchdog's `recordTimeout`
				// path, consistent with the async watchdog. It NEVER hangs and NEVER throws for a timeout.
				delegateAndWait: async ({ session, task, bot, timeoutMinutes }, ctx): Promise<DelegateWaitResult> => {
					if (ctx.principal?.kind === "worker" && ctx.principal.session !== session) {
						throw forbidden("viperfx.board: a worker may only delegate for its own session");
					}
					const s = openStore();
					requireEnabled(s);
					const config = s.config();
					const delegated = await runDelegate(
						{ session, task, ...(bot !== undefined ? { bot } : {}) },
						{
							wakeBots: config.wakeBots,
							listBots: () => botsFor(config),
							resolveChannel: async (sess) => (await resolveSessionChannel(s, sess)).channel,
							nextTaskId: () => s.nextTaskId(),
							mintNonce,
							callbackUrlFor: (taskId) => callbackUrlFor(config.callbackBaseUrl, taskId),
							insertTask: (args) => s.insertTask(args),
							wake: wake(config),
							now: () => Date.now(),
						},
					);
					if (delegated.tracked) refreshChannelSnapshot(s, delegated.channel);
					// Refused (unknown bot) — no task was created; return the refusal inline.
					if (!delegated.tracked || delegated.error !== undefined) {
						return buildRefusalResult(
							delegated.taskId,
							delegated.error ?? "viperfx.board: the task could not be created",
							delegated.knownBots,
						);
					}
					const taskId = delegated.taskId;
					s.markInlineWait(taskId);
					const timeoutMs = resolveWaitTimeoutMs(timeoutMinutes, config.taskTimeoutMinutes);
					// A result may already have arrived in the wake window (before the waiter is registered): the store is the
					// source of truth, so check it first.
					const already = s.terminalOutcome(taskId);
					if (already) return buildWaitResult(taskId, already);
					const outcome = await new Promise<TerminalOutcome>((resolve) => {
						const { promise, dispose } = waiters.register(taskId);
						let settled = false;
						let timer: ReturnType<typeof setTimeout> | undefined;
						const finish = (o: TerminalOutcome) => {
							if (settled) return;
							settled = true;
							if (timer !== undefined) clearTimeout(timer);
							dispose();
							resolve(o);
						};
						void promise.then(finish);
						timer = setTimeout(() => {
							// On timeout the store is still authoritative: a result or the watchdog may have closed the task in the
							// same instant. Otherwise mark it timed out through the watchdog's idempotent `recordTimeout` path.
							const current = s.terminalOutcome(taskId);
							if (current) {
								finish(current);
								return;
							}
							const reason = timeoutReason(delegated.bot, timeoutMs);
							if (s.recordTimeout(taskId, reason, Date.now())) refreshChannelSnapshot(s, delegated.channel);
							finish({ state: "timeout", text: reason });
						}, timeoutMs);
					});
					return buildWaitResult(taskId, outcome);
				},

				// A liveness ping: a tiny tracked task with the canned ping text. Reuses the whole delegate path, so the
				// synchronous return carries `woke` (webhook accepted) and the bot's heartbeat returns asynchronously
				// through the native result route, delivered into this session like any result (or a watchdog timeout).
				pingBot: async ({ session, bot }, ctx) => {
					if (ctx.principal?.kind === "worker" && ctx.principal.session !== session) {
						throw forbidden("viperfx.board: a worker may only ping a bot for its own session");
					}
					const s = openStore();
					requireEnabled(s);
					const config = s.config();
					const result = await runDelegate(
						{ session, task: buildPingTask(), bot },
						{
							wakeBots: config.wakeBots,
							listBots: () => botsFor(config),
							resolveChannel: async (sess) => (await resolveSessionChannel(s, sess)).channel,
							nextTaskId: () => s.nextTaskId(),
							mintNonce,
							callbackUrlFor: (taskId) => callbackUrlFor(config.callbackBaseUrl, taskId),
							insertTask: (args) => s.insertTask(args),
							wake: wake(config),
							now: () => Date.now(),
						},
					);
					if (result.tracked) refreshChannelSnapshot(s, result.channel);
					if (result.error !== undefined) {
						return {
							bot: result.bot,
							taskId: result.taskId,
							woke: result.woke,
							tracked: result.tracked,
							error: result.error,
							...(result.knownBots !== undefined ? { knownBots: result.knownBots } : {}),
						};
					}
					return {
						bot: result.bot,
						taskId: result.taskId,
						woke: result.woke,
						tracked: result.tracked,
						note: buildPingNote(result.woke),
					};
				},

				listTasks: async ({ session, filter }) => {
					const s = openStore();
					requireEnabled(s);
					const { channel } = await resolveSessionChannel(s, session);
					const want = filter?.trim();
					const tasks = s.tasksInChannel(channel).filter((t) => !want || want === "all" || t.state === want);
					const toSummary = (t: (typeof tasks)[number]): TaskSummary => ({
						id: t.id,
						text: t.text,
						state: t.state,
						bot: t.bot,
						createdAt: t.createdAt,
					});
					return { tasks: tasks.map(toSummary) };
				},

				getTask: async ({ id }): Promise<TaskDetail> => {
					const s = openStore();
					requireEnabled(s);
					const t = s.taskById(id);
					if (!t) throw forbidden(`viperfx.board: no task ${id} (this plugin did not delegate it)`);
					return {
						id: t.id,
						text: t.text,
						state: t.state,
						bot: t.bot,
						createdAt: t.createdAt,
						result: t.state === "completed" ? t.result : null,
						reason: t.state === "failed" ? t.result : null,
					};
				},

				replyToTask: async ({ session, taskId, text }, ctx): Promise<ReplyTaskResult> => {
					if (ctx.principal?.kind === "worker" && ctx.principal.session !== session) {
						throw forbidden("viperfx.board: a worker may only reply to a task for its own session");
					}
					const s = openStore();
					requireEnabled(s);
					const config = s.config();
					const channel = s.nativeTaskById(taskId)?.channel;
					const outcome = await runReply(
						{ session, taskId, text },
						{
							wakeBots: config.wakeBots,
							trackedTaskById: (id) => s.trackedTaskById(id),
							reopenTask: (id) => s.reopenTask(id),
							mintNonce,
							setNativeNonce: (id, nonce) => s.setNativeNonce(id, nonce),
							callbackUrlFor: (id) => callbackUrlFor(config.callbackBaseUrl, id),
							wake: wake(config),
						},
					);
					if (outcome.kind === "not-owned") {
						throw forbidden(`viperfx.board: this session did not delegate task ${taskId} (cannot reply to it)`);
					}
					if (channel) refreshChannelSnapshot(s, channel);
					return { taskId, posted: outcome.posted, woke: outcome.woke };
				},

				listProjectTasks: async ({ session }): Promise<ProjectTasksResult> => {
					const s = openStore();
					requireEnabled(s);
					return fetchProjectBoard(s, session);
				},

				// Archives tasks from the board (the owner clearing stale/answered cards). The rows stay in the store;
				// each touched channel gets a fresh pushed snapshot so every open pane updates at once.
				dismissTasks: async ({ taskIds }): Promise<{ dismissed: number }> => {
					const s = openStore();
					requireEnabled(s);
					const touched = new Set<string>();
					let dismissed = 0;
					for (const id of taskIds) {
						const channel = s.channelOf(id);
						if (s.dismiss(id)) {
							dismissed++;
							if (channel) touched.add(channel);
						}
					}
					for (const channel of touched) refreshChannelSnapshot(s, channel);
					return { dismissed };
				},

				status: async (): Promise<Status> => {
					const s = openStore();
					return {
						enabled: s.config().enabled,
						tracked: s.trackedCount(),
						delivered: s.deliveredCount(),
						documents: s.docCount(),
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
	// params), so one `hub` subscriber per open pane. The `board` member FOLLOWS an in-memory snapshot the mutation
	// paths refresh; the pane re-renders the instant it changes, with no web-side poll timer.
	host.serve(
		ProjectBoard,
		({ session }, _principal, _admitted, svcSelf) => {
			const runtime = svcSelf.registry(ServerRuntime);
			const openStore = () => ensureStore(runtime.value.dataDir);
			const board = svcSelf.follow(async (observer) => {
				const s = openStore();
				if (!s.config().enabled) {
					return { value: { channel: "", project: null, tasks: [] } as ProjectTasksResult, detach: () => {} };
				}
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
					last: initial,
					notify: (snapshot) => advanceWith(observer, snapshot),
				};
				const unsubscribe = hub.add(subscriber);
				return { value: initial, detach: unsubscribe };
			});
			return { board };
		},
		{
			admit: (params, principal, admitSelf) => {
				if (principal?.kind === "worker" || principal?.kind === "server") return constant(allow({}));
				if (principal === undefined) return constant(deny("viperfx.board: authentication required"));
				return admitOwner(params, principal, admitSelf);
			},
		},
	);
});
