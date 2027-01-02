// Worker facet for `viperfx.board`: the `viperfx__board__*` Code Mode tools a session's agent uses to delegate a task
// to an external roster bot and get its result back in-session. Every tool is a thin call to the server `BoardService`
// (the plugin's own store is the task store; the bot is woken over its webhook and POSTs its result back to Pi). The
// delegating session is the worker's own session (not an argument), so a result is delivered back to the right place
// and a worker cannot act on another session's behalf.

import {
	arr,
	contribute,
	defineFacet,
	type FacetHost,
	int,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	BoardService,
	BotListingSchema,
	DelegateResultSchema,
	DelegateWaitResultSchema,
	MAX_WAIT_TIMEOUT_MINUTES,
	MIN_WAIT_TIMEOUT_MINUTES,
	PingResultSchema,
	ReplyTaskResultSchema,
	StatusSchema,
	TaskDetailSchema,
	TaskSummarySchema,
} from "./contract.ts";
import { boardPlugin } from "./plugin.ts";

export default defineFacet((host: FacetHost<PiRoamPrincipal>) => {
	contribute(host, boardPlugin.id("harness"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = runtime.value.session;

		const delegateTool = defineTool({
			name: "viperfx__board__delegate_to_board",
			description:
				"Delegate a task to an external roster bot and get its result back in THIS session. Call `list_bots` first to see each bot's purpose and how to task it, then pick the `bot` that fits. Give `task` (what to do) and `bot` (who does it). The task is tracked in this session; the bot is woken over its webhook with the task and a one-time callback, and when it POSTs its result back, that result is delivered into THIS session automatically. `woke` says whether the bot's wake webhook fired, and `taskHint` echoes how best to frame its task. If `bot` is unknown (no catalog entry and no webhook config) NO task is created and the result carries `error` plus `knownBots`; call `list_bots` and retry with a known slug. Returns the created task's id and `pending` state.",
			parameters: obj({
				task: str({ min: 1, max: 20_000 }),
				bot: opt(str({ max: 200 })),
			}),
			structuredOutputSchema: DelegateResultSchema,
			replay: "unsafe",
			execute: async ({ task, bot }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(BoardService, {})).delegate(
								{ session, task, ...(bot !== undefined ? { bot } : {}) },
								ctx,
							),
						context,
					),
				),
		});

		const delegateAndWaitTool = defineTool({
			name: "viperfx__board__delegate_and_wait",
			description:
				"Delegate a task to a roster bot and BLOCK until its result is ready, then return it INLINE in ONE tool call — the synchronous sibling of `delegate_to_board`. Use this when you must have the bot's answer before you continue THIS turn, above all inside a Kurowire grid: an agent that used the async `delegate_to_board` would have to end its turn to wait, and the grid reads a turn-end as the task's answer, so it would deliver a premature 'running' answer and strand the real one. `delegate_and_wait` gets you the real result first; you then compose your answer and end your turn, and the grid delivers the REAL answer up the chain. Give `task`, `bot`, and optionally `timeoutMinutes` (1–15, default 5). Returns `{ taskId, state, result?, error? }`: `state` is `completed` (result in `result`), `failed` (reason in `error`), `timeout` (no reply within the wait — the task is marked timed out; a late result is still recorded but not pushed back), or empty with `error`+`knownBots` when `bot` is unknown. For SLOW bots (minutes) prefer the async `delegate_to_board` + let the watchdog close it out; this tool is for fast bots.",
			parameters: obj({
				task: str({ min: 1, max: 20_000 }),
				bot: opt(str({ max: 200 })),
				timeoutMinutes: opt(int({ min: MIN_WAIT_TIMEOUT_MINUTES, max: MAX_WAIT_TIMEOUT_MINUTES })),
			}),
			structuredOutputSchema: DelegateWaitResultSchema,
			replay: "unsafe",
			execute: async ({ task, bot, timeoutMinutes }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(BoardService, {})).delegateAndWait(
								{
									session,
									task,
									...(bot !== undefined ? { bot } : {}),
									...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
								},
								ctx,
							),
						context,
					),
				),
		});

		const pingTool = defineTool({
			name: "viperfx__board__ping_bot",
			description:
				"Check a roster bot is alive before delegating real work to it. Sends a lightweight liveness ping: a tiny tracked task whose only instruction is to reply at once. The return is SYNCHRONOUS for `woke` (whether the bot's wake webhook accepted the ping), while the bot's heartbeat returns ASYNCHRONOUSLY and is delivered into THIS session like a normal result — so `woke:true` means reachable, and a heartbeat message arriving shortly after means the bot is actually answering. If no heartbeat comes within the task timeout, you'll get a timeout notice instead. If `bot` is unknown the ping carries `error` + `knownBots` and no task is created. Returns `{ bot, taskId, woke, tracked, note }`.",
			parameters: obj({ bot: str({ min: 1, max: 200 }) }),
			structuredOutputSchema: PingResultSchema,
			replay: "unsafe",
			execute: async ({ bot }, _api, context) =>
				answered(
					await chord(async (ctx) => (await ctx.get(BoardService, {})).pingBot({ session, bot }, ctx), context),
				),
		});

		const listBotsTool = defineTool({
			name: "viperfx__board__list_bots",
			description:
				"List the roster bots you can delegate to, so you know which to pick and how to task it. Returns each bot's `slug` (pass as `delegate_to_board`'s `bot`), `name`, `purpose` (what it is for), `taskHint` (how best to frame its task), and `wired` (whether its wake webhook is configured — an unwired bot still accepts a task but is not auto-woken). Includes catalog-described bots and any bot with a webhook config. No secrets are returned. Call this before `delegate_to_board` when choosing a bot.",
			parameters: obj({}),
			structuredOutputSchema: obj({ bots: arr(BotListingSchema) }),
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(BoardService, {})).listBots({}, ctx), context)),
		});

		const listTool = defineTool({
			name: "viperfx__board__list_board_tasks",
			description:
				"List THIS project's delegated tasks (from this session's project channel). `filter` is a task state: `pending` (awaiting a result), `completed`, `failed`, or `all` (default shows every state). Each task carries its id, text, state, bot and creation time.",
			parameters: obj({ filter: opt(str({ max: 50 })) }),
			structuredOutputSchema: obj({ tasks: arr(TaskSummarySchema) }),
			replay: "safe",
			execute: async ({ filter }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(BoardService, {})).listTasks(
								{ session, ...(filter !== undefined ? { filter } : {}) },
								ctx,
							),
						context,
					),
				),
		});

		const getTool = defineTool({
			name: "viperfx__board__get_task",
			description:
				"Read one delegated task by id: its current state (pending/completed/failed), its result or error, bot, and creation time.",
			parameters: obj({ id: str({ min: 1, max: 100 }) }),
			structuredOutputSchema: TaskDetailSchema,
			replay: "safe",
			execute: async ({ id }, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(BoardService, {})).getTask({ id }, ctx), context)),
		});

		const replyTool = defineTool({
			name: "viperfx__board__reply_to_task",
			description:
				"Follow up on a task THIS session delegated (by `taskId`): re-wake its bot with the follow-up `text` as a fresh task and re-open the task for another result. Use it to answer a bot's question, ask for a revision, or add context after delegating — even after the task completed. You may only reply to a task this session delegated. The bot's new result is delivered back into THIS session. `woke` says whether the bot's wake webhook fired (false when waking is off, there is no bot, or it failed). Returns `{ taskId, posted, woke }`.",
			parameters: obj({ taskId: str({ min: 1, max: 100 }), text: str({ min: 1, max: 20_000 }) }),
			structuredOutputSchema: ReplyTaskResultSchema,
			replay: "unsafe",
			execute: async ({ taskId, text }, _api, context) =>
				answered(
					await chord(
						async (ctx) => (await ctx.get(BoardService, {})).replyToTask({ session, taskId, text }, ctx),
						context,
					),
				),
		});

		const statusTool = defineTool({
			name: "viperfx__board__status",
			description:
				"Read board status: whether it is enabled, how many delegated tasks are awaiting a result, how many have been delivered back, and how many were saved as documents.",
			parameters: obj({}),
			structuredOutputSchema: StatusSchema,
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(BoardService, {})).status({}, ctx), context)),
		});

		const extension = defineExtension({
			name: boardPlugin.id("extension"),
			namespace: {
				name: "viperfx__board",
				description:
					"Delegate tasks to external roster bots and get results back in-session: list_bots (each bot's purpose and how to task it), delegate_to_board (create a task and wake the bot; the result returns later in-session), delegate_and_wait (the synchronous sibling — block until the result is ready and return it inline in one turn, for fast bots and for composing a bot step inside a Kurowire grid), ping_bot (check a bot is alive before delegating), reply_to_task (follow up on a delegated task and re-wake its bot), list_board_tasks, get_task, and status. The plugin's own store tracks tasks; there is no external board. A delegated task that a bot never answers is timed out by a server watchdog, so a caller never waits forever.",
			},
			tools: [listBotsTool, delegateTool, delegateAndWaitTool, pingTool, replyTool, listTool, getTool, statusTool],
			hooks: [],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
