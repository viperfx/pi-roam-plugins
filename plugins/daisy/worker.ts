// Worker facet for `rcarmo.daisy`: read-only Code Mode tools. The worker never
// execs or reaches a machine itself — scans go through the server service, which
// enforces Work access on the target machine for the calling agent.

import {
	arr,
	bool,
	contribute,
	defineFacet,
	int,
	lit,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { DaisyTargetSchema, MAX_DEPTH, ScanSummarySchema, SegmentDetailSchema, SegmentPageSchema } from "./contract.ts";
import { DaisyService } from "./own.ts";
import { DaisyPaneCloseRequests, serveDaisyPaneClose } from "./pane-close.worker.ts";
import { daisyPlugin } from "./plugin.ts";

const NAMESPACE = "rcarmo__daisy";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveDaisyPaneClose(host);
	contribute(host, daisyPlugin.id("tools"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = runtime.value.session;

		const targetsTool = defineTool({
			name: `${NAMESPACE}__storage__targets`,
			description:
				"Lists machines Daisy can scan in this session's workspace (This device, SSH hosts, Radius and Hydra machines, any machine kind), with access and last-seen status. Read-only.",
			parameters: obj({}),
			structuredOutputSchema: obj({ targets: arr(DaisyTargetSchema, { max: 500 }) }),
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered({
					targets: await chord(
						async (ctx) => (await ctx.get(DaisyService, {})).targets({ workspace: session }, ctx),
						context,
					),
				}),
		});

		const scanTool = defineTool({
			name: `${NAMESPACE}__storage__scan`,
			description:
				"Scans storage use below a folder on a machine and returns a snapshot (scanId) with the total, method (du allocated usage or walk apparent size), capacity when known, warnings, change counts against the previous snapshot and the largest segments with stable segment ids (their paths). Requires Work access on the machine. Read-only; nothing is deleted or changed. Use rcarmo__daisy__storage__targets first to find machine ids, then rcarmo__daisy__storage__segments / __segment with the scanId to explore the same segments the pane shows. Root may be ~ for the machine account's home or an absolute path. gitignore: true skips what .gitignore files below the root ignore and forces the apparent-size walk, so ignored entries are excluded from the total; it cannot combine with oneFileSystem. Pi-managed folders are excluded and refused as roots unless includePiFiles: true, which shows them like any other folder. A walk counts every hard link and the full length of sparse files, so its total can exceed allocated space; warnings say so.",
			parameters: obj({
				machine: str({ min: 1, max: 200 }),
				root: opt(str({ min: 1, max: 1024 })),
				depth: opt(int({ min: 1, max: MAX_DEPTH })),
				ignoreDefaults: opt(bool()),
				extraIgnores: opt(arr(str({ min: 1, max: 200 }), { max: 50 })),
				oneFileSystem: opt(bool()),
				gitignore: opt(bool()),
				includePiFiles: opt(bool()),
			}),
			structuredOutputSchema: ScanSummarySchema,
			replay: "safe",
			execute: async (args, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(DaisyService, {})).scanSummary(
								{
									scanId: `agent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
									workspace: session,
									machine: args.machine,
									root: args.root ?? "~",
									...(args.depth !== undefined ? { depth: args.depth } : {}),
									...(args.ignoreDefaults !== undefined ? { ignoreDefaults: args.ignoreDefaults } : {}),
									...(args.extraIgnores !== undefined ? { extraIgnores: args.extraIgnores } : {}),
									...(args.oneFileSystem !== undefined ? { oneFileSystem: args.oneFileSystem } : {}),
									...(args.gitignore !== undefined ? { gitignore: args.gitignore } : {}),
									...(args.includePiFiles !== undefined ? { includePiFiles: args.includePiFiles } : {}),
								},
								ctx,
							),
						context,
					),
				),
		});

		const segmentsTool = defineTool({
			name: `${NAMESPACE}__storage__segments`,
			description:
				"Lists segments (folders/files) of a Daisy scan snapshot with the same ids, paths and sizes the pane shows: size, share of root and parent, kind, depth, children count and delta against the previous snapshot. Pass scanId from rcarmo__daisy__storage__scan to pin the snapshot, or omit it for the latest scan of the machine. Filter with parentPath (direct children only) or query (path/name substring); sort by size, name, path or delta; paginate with offset/limit (max 200). Returns null when no snapshot is retained. Read-only.",
			parameters: obj({
				machine: str({ min: 1, max: 200 }),
				scanId: opt(str({ min: 1, max: 100 })),
				parentPath: opt(str({ max: 4096 })),
				query: opt(str({ max: 500 })),
				sort: opt(union([lit("size"), lit("name"), lit("path"), lit("delta")])),
				offset: opt(int({ min: 0 })),
				limit: opt(int({ min: 1, max: 200 })),
				includeRoot: opt(bool()),
			}),
			structuredOutputSchema: union([SegmentPageSchema, nul()]),
			replay: "safe",
			execute: async (args, _api, context) =>
				answered(
					await chord(
						async (ctx) => (await ctx.get(DaisyService, {})).segments({ workspace: session, ...args }, ctx),
						context,
					),
				),
		});

		const segmentTool = defineTool({
			name: `${NAMESPACE}__storage__segment`,
			description:
				"Ask about one Daisy segment by its id (its path, as shown in the pane and in rcarmo__daisy__storage__segments): its size and shares, parent, direct children and largest descendants, with snapshot total and capacity context. Pass scanId to pin the snapshot the person is looking at. Returns null when the snapshot or segment is not retained. Read-only.",
			parameters: obj({
				machine: str({ min: 1, max: 200 }),
				scanId: opt(str({ min: 1, max: 100 })),
				segmentId: str({ min: 1, max: 4096 }),
				limit: opt(int({ min: 1, max: 200 })),
			}),
			structuredOutputSchema: union([SegmentDetailSchema, nul()]),
			replay: "safe",
			execute: async (args, _api, context) =>
				answered(
					await chord(
						async (ctx) => (await ctx.get(DaisyService, {})).segment({ workspace: session, ...args }, ctx),
						context,
					),
				),
		});

		const openPaneTool = defineTool({
			name: `${NAMESPACE}__pane__open`,
			description:
				"Open the Daisy storage sunburst side-pane beside the conversation for everyone viewing this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: daisyPlugin.id("pane"), value: "" }, ctx),
					context,
				);
				return answered({ opened: true as const });
			},
		});

		const closePaneTool = defineTool({
			name: `${NAMESPACE}__pane__close`,
			description:
				"Request closing any open Daisy side-pane tabs in this session. Returns requested: true; a tab with unsaved state may stay open.",
			parameters: obj({}),
			structuredOutputSchema: obj({ requested: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await chord(async (ctx) => (await ctx.get(DaisyPaneCloseRequests, {})).close({}, ctx), context);
				return answered({ requested: true as const });
			},
		});

		const extension = defineExtension({
			name: daisyPlugin.id("hooks"),
			namespace: {
				name: NAMESPACE,
				description:
					"Daisy storage sunburst: list scannable machines, scan storage use on any of them (read-only), explore scan segments by id/path, and open or close the Daisy pane.",
			},
			tools: [targetsTool, scanTool, segmentsTool, segmentTool, openPaneTool, closePaneTool],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
