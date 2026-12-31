// Worker facet for `viperfx.board`: the `viperfx__board__*` Code Mode tools a session's agent uses to delegate a task
// to the board and work the queue. Every tool is a thin call to the server `BoardService` (all board HTTP runs on the
// server). The delegating session is the worker's own session (not an argument), so a completion is delivered back to
// the right place and a worker cannot delegate on another session's behalf.

import {
	arr,
	contribute,
	defineFacet,
	type FacetHost,
	map,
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
	ClaimResultSchema,
	DelegateResultSchema,
	ReplyTaskResultSchema,
	StatusSchema,
	TaskDetailSchema,
	TaskSummarySchema,
	WriteResultSchema,
} from "./contract.ts";
import { boardPlugin } from "./plugin.ts";

export default defineFacet((host: FacetHost<PiRoamPrincipal>) => {
	contribute(host, boardPlugin.id("harness"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = runtime.value.session;

		const delegateTool = defineTool({
			name: "viperfx__board__delegate_to_board",
			description:
				"Delegate a task to the shared Vercel Board's `work` queue. Call `list_bots` first to see each roster bot's purpose and how to task it, then pick the `bot` that fits. Give `task` (what to do), optionally `bot` (routes it with a `bot=<name>` label), `needs` (task ids this one waits for), and extra `labels`. The task is created as this session; when it completes (or fails) on the board, its result is delivered back into THIS session automatically. When a known `bot` is given, its wake webhook is fired so it starts without a manual nudge — `woke` says whether that succeeded, and `taskHint` echoes how best to frame its task. If `bot` is unknown (no catalog entry and no webhook config) NO task is created and the result carries `error` plus `knownBots`; call `list_bots` and retry with a known slug. Returns the created task's id and state.",
			parameters: obj({
				task: str({ min: 1, max: 20_000 }),
				bot: opt(str({ max: 200 })),
				needs: opt(arr(str({ max: 100 }))),
				labels: opt(map(str())),
			}),
			structuredOutputSchema: DelegateResultSchema,
			replay: "unsafe",
			execute: async ({ task, bot, needs, labels }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(BoardService, {})).delegate(
								{
									session,
									task,
									...(bot !== undefined ? { bot } : {}),
									...(needs !== undefined ? { needs } : {}),
									...(labels !== undefined ? { labels } : {}),
								},
								ctx,
							),
						context,
					),
				),
		});

		const listBotsTool = defineTool({
			name: "viperfx__board__list_bots",
			description:
				"List the roster bots you can delegate to on the board, so you know which to pick and how to task it. Returns each bot's `slug` (pass as `delegate_to_board`'s `bot`), `name`, `purpose` (what it is for), `taskHint` (how best to frame its task), and `wired` (whether its wake webhook is configured — an unwired bot still accepts a task but is not auto-woken). Includes catalog-described bots and any bot with a webhook config. No secrets are returned. Call this before `delegate_to_board` when choosing a bot.",
			parameters: obj({}),
			structuredOutputSchema: obj({ bots: arr(BotListingSchema) }),
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(BoardService, {})).listBots({}, ctx), context)),
		});

		const listTool = defineTool({
			name: "viperfx__board__list_board_tasks",
			description:
				"List tasks in the board's `work` queue. `filter` is a task state: `open` (default), `all`, or one of `claimed`, `completed`, `failed`, `blocked`, `canceled`, `ready`, `waiting`.",
			parameters: obj({ filter: opt(str({ max: 50 })) }),
			structuredOutputSchema: obj({ tasks: arr(TaskSummarySchema) }),
			replay: "safe",
			execute: async ({ filter }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(BoardService, {})).listTasks({ ...(filter !== undefined ? { filter } : {}) }, ctx),
						context,
					),
				),
		});

		const getTool = defineTool({
			name: "viperfx__board__get_task",
			description: "Read one board task by id: its current state, result/reason, labels, and thread replies.",
			parameters: obj({ id: str({ min: 1, max: 100 }) }),
			structuredOutputSchema: TaskDetailSchema,
			replay: "safe",
			execute: async ({ id }, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(BoardService, {})).getTask({ id }, ctx), context)),
		});

		const claimTool = defineTool({
			name: "viperfx__board__claim_task",
			description:
				"Claim a board task by id so this session can work it, holding a lease. The claim fence is kept by the plugin — use `complete_task` / `fail_task` with the same id to finish it; you never handle the claim token.",
			parameters: obj({ id: str({ min: 1, max: 100 }) }),
			structuredOutputSchema: ClaimResultSchema,
			replay: "unsafe",
			execute: async ({ id }, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(BoardService, {})).claimTask({ id }, ctx), context)),
		});

		const completeTool = defineTool({
			name: "viperfx__board__complete_task",
			description:
				"Complete a board task you claimed (by id), optionally with a `result` string. Uses the claim the plugin holds for that task.",
			parameters: obj({ id: str({ min: 1, max: 100 }), result: opt(str({ max: 20_000 })) }),
			structuredOutputSchema: WriteResultSchema,
			replay: "unsafe",
			execute: async ({ id, result }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(BoardService, {})).completeTask(
								{ id, ...(result !== undefined ? { result } : {}) },
								ctx,
							),
						context,
					),
				),
		});

		const failTool = defineTool({
			name: "viperfx__board__fail_task",
			description:
				"Fail a board task you claimed (by id) with a short `reason`. Uses the claim the plugin holds for that task.",
			parameters: obj({ id: str({ min: 1, max: 100 }), reason: str({ min: 1, max: 2000 }) }),
			structuredOutputSchema: WriteResultSchema,
			replay: "unsafe",
			execute: async ({ id, reason }, _api, context) =>
				answered(
					await chord(async (ctx) => (await ctx.get(BoardService, {})).failTask({ id, reason }, ctx), context),
				),
		});

		const replyTool = defineTool({
			name: "viperfx__board__reply_to_task",
			description:
				"Post a follow-up reply on a board task THIS session delegated (by `taskId`), then re-wake its bot so it reads the follow-up. Use it to answer a bot's question, ask for a revision, or add context after delegating — even after the task completed: replying re-opens deliver-back so the bot's follow-up answer is forwarded back into THIS session. You may only reply to a task this session delegated. `woke` says whether the bot's wake webhook fired (false when waking is off, there is no bot, or it failed — the reply still posts). Returns `{ taskId, posted, woke }`.",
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
				"Read board integration status: whether it is enabled, the board URL and channel, how many delegated tasks are awaiting a result, how many have been delivered back, and the last error (if any).",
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
					"Delegate tasks to the shared Vercel Board and get results back in-session: list_bots (each roster bot's purpose and how to task it), delegate_to_board (create a task routed by bot), reply_to_task (follow up on a delegated task and re-wake its bot), list_board_tasks, get_task, claim_task / complete_task / fail_task to work the queue, and status.",
			},
			tools: [
				listBotsTool,
				delegateTool,
				replyTool,
				listTool,
				getTool,
				claimTool,
				completeTool,
				failTool,
				statusTool,
			],
			hooks: [],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
