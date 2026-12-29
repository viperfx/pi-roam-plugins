// Session tools. Board I/O and capability checks live on the server.
import {
	arr,
	bool,
	checkValue,
	contribute,
	defineFacet,
	invalid,
	isFullPath,
	lit,
	obj,
	opt,
	type PiRoamPrincipal,
	resolvedPath,
	str,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { conversationKey, ShownPart } from "@earendil-works/pi-roam/v1/harness";
import { chord, type ExecutionEnv, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, SessionHarness, Shows, switchedTools } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	AgentChangeBoardResultSchema,
	AgentGuideBoardResultSchema,
	AgentReadBoardResultSchema,
	encodeKanbanShowSpot,
	isKanbanBoardPath,
	KANBAN_PANE_ID,
	KanbanAgentService,
	KanbanGuideInputSchema,
	KanbanOperationSchema,
	type KanbanSpot,
	KanbanToolsKind,
	MAX_KANBAN_BATCH_OPS,
	RevisionSchema,
} from "./contract.ts";
import { KanbanPaneCloseRequests, serveKanbanPaneClose } from "./pane-close.worker.ts";
import { kanbanPlugin } from "./plugin.ts";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveKanbanPaneClose(host);

	contribute(host, kanbanPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);
		const session = self.registry(WorkerRuntime).value.session;

		const resolveBoardTarget = async (options: {
			readonly path: string;
			readonly explicitMachine: MachineId | undefined;
			readonly conversationId: Parameters<typeof conversationKey>[0];

			readonly requireExisting: boolean;
			readonly context: Parameters<ExecutionEnv["canonicalPath"]>[1];
		}): Promise<KanbanSpot> => {
			const { path, explicitMachine, conversationId, requireExisting, context } = options;
			const open = harness.value;
			const convLoc = open ? await open.location(conversationKey(conversationId), context) : undefined;
			const resolvedMachine = explicitMachine ?? convLoc?.machine;
			if (!resolvedMachine) {
				throw invalid("args", "rcarmo.kanban: session has no active machine; pass `machine` explicitly.");
			}

			const sameMachine = !explicitMachine || explicitMachine === convLoc?.machine;
			let full: string | undefined;
			if (isFullPath(path)) {
				full = resolvedPath(path, "") ?? path;
			} else if (sameMachine && convLoc?.folder) {
				full = resolvedPath(convLoc.folder, path) ?? undefined;
			}
			if (!full || !isFullPath(full)) {
				throw invalid(
					"args",
					"rcarmo.kanban: relative `path` requires an active working folder on the target machine.",
				);
			}
			if (!isKanbanBoardPath(full)) {
				throw invalid("args", 'rcarmo.kanban: `path` must end with ".kanban.md".');
			}

			if (requireExisting)
				return chord(
					async (ctx) =>
						(await ctx.get(KanbanAgentService, { session })).openTarget(
							{ machine: resolvedMachine, path: full },
							ctx,
						),
					context,
				);
			return { machine: resolvedMachine, path: full };
		};

		const openTool = defineTool({
			name: "rcarmo__kanban__board__open",
			description:
				"Open a .kanban.md board beside the conversation for viewers of this session without taking focus. Each viewer checks their own machine and file access.",
			parameters: obj({
				path: str({ min: 1, max: 4096 }),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				opened: lit(true),
				machine: MachineId,
				path: str(),
				pickerFallback: opt(bool()),
			}),
			replay: "safe",
			execute: async ({ path, machine: explicitMachine }, api, context) => {
				const spot = await resolveBoardTarget({
					path,
					explicitMachine,
					conversationId: api.conversationId,

					requireExisting: true,
					context,
				});

				const encoded = encodeKanbanShowSpot(spot);
				const fitsShownPart = checkValue(ShownPart, { part: KANBAN_PANE_ID, value: encoded }) === undefined;
				const wireValue = fitsShownPart ? encoded : "";
				if (checkValue(ShownPart, { part: KANBAN_PANE_ID, value: wireValue }) !== undefined) {
					throw invalid("args", "rcarmo.kanban: unable to encode Kanban pane open request.");
				}

				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: KANBAN_PANE_ID, value: wireValue }, ctx),
					context,
				);

				return answered({
					opened: true as const,
					machine: spot.machine,
					path: spot.path,
					...(!fitsShownPart ? { pickerFallback: true as const } : {}),
				});
			},
		});

		const closeTool = defineTool({
			name: "rcarmo__kanban__board__close",
			description:
				"Request closing clean Kanban side-panes in this session, optionally targeting an exact .kanban.md `path` (and `machine`).",
			parameters: obj({
				path: opt(str({ min: 1, max: 4096 })),
				machine: opt(MachineId),
			}),
			structuredOutputSchema: obj({
				requested: lit(true),
			}),
			replay: "unsafe",
			execute: async ({ path, machine: explicitMachine }, api, context) => {
				if (path === undefined && explicitMachine !== undefined) {
					throw invalid(
						"args",
						"rcarmo.kanban: pass `path` when targeting `machine`, or omit both to close all clean Kanban tabs.",
					);
				}

				const target =
					path === undefined
						? undefined
						: await resolveBoardTarget({
								path,
								explicitMachine,
								conversationId: api.conversationId,

								requireExisting: false,
								context,
							});

				await chord(
					async (ctx) =>
						(await ctx.get(KanbanPaneCloseRequests, {})).close(
							{ ...(target === undefined ? {} : { target }) },
							ctx,
						),
					context,
				);
				return answered({ requested: true as const });
			},
		});

		const spotFields = { path: str({ min: 1, max: 4096 }), machine: opt(MachineId) };
		const read = defineTool({
			name: "rcarmo__kanban__board__read",
			description:
				"Read a session-folder .kanban.md board, its canonical path, revision, lanes, cards, links and active viewers. IDs apply only to that revision.",
			parameters: obj(spotFields),
			structuredOutputSchema: AgentReadBoardResultSchema,
			replay: "safe",
			execute: async ({ path, machine }, api, context) => {
				const spot = await resolveBoardTarget({
					path,
					explicitMachine: machine,
					conversationId: api.conversationId,
					context,
					requireExisting: false,
				});
				return answered(
					await chord(
						async (ctx) => (await ctx.get(KanbanAgentService, { session })).readBoard(spot, ctx),
						context,
					),
				);
			},
		});
		const change = defineTool({
			name: "rcarmo__kanban__board__change",
			description:
				"Save one atomic batch to the exact canonical path and full expectedRevision from read. Requires a local File editor grant. Prefer {id}; clientId on additions permits {id:'new:<clientId>'} later in this batch. Positions are zero based. Re-read on conflict; do not retry stale operations.",
			parameters: obj({
				...spotFields,
				expectedRevision: RevisionSchema,
				operations: arr(KanbanOperationSchema, { min: 1, max: MAX_KANBAN_BATCH_OPS }),
			}),
			structuredOutputSchema: AgentChangeBoardResultSchema,
			replay: "unsafe",
			execute: async ({ path, machine, operations, expectedRevision }, api, context) => {
				const spot = await resolveBoardTarget({
					path,
					explicitMachine: machine,
					conversationId: api.conversationId,
					context,
					requireExisting: false,
				});
				return answered(
					await chord(
						async (ctx) =>
							(await ctx.get(KanbanAgentService, { session })).changeBoard(
								{ ...spot, operations, expectedRevision },
								ctx,
							),
						context,
					),
				);
			},
		});
		const guide = defineTool({
			name: "rcarmo__kanban__board__guide",
			description:
				"Point at a saved item (kind, targetId and relative rx, ry), highlight IDs or share callouts for five minutes. Pass the canonical path and guide.revision from read. No file edits.",
			parameters: obj({ ...spotFields, guide: KanbanGuideInputSchema }),
			structuredOutputSchema: AgentGuideBoardResultSchema,
			replay: "unsafe",
			execute: async ({ path, machine, guide }, api, context) => {
				const spot = await resolveBoardTarget({
					path,
					explicitMachine: machine,
					conversationId: api.conversationId,
					context,
					requireExisting: false,
				});
				return answered(
					await chord(
						async (ctx) => (await ctx.get(KanbanAgentService, { session })).guideBoard({ ...spot, guide }, ctx),
						context,
					),
				);
			},
		});
		switchedTools(self, KanbanToolsKind, [openTool, closeTool, read, change, guide], {
			name: "rcarmo__kanban",
			description: "Open, inspect, guide or edit session-folder .kanban.md boards.",
		});
	});
});
