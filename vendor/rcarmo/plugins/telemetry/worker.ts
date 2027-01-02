// Worker facet for `rcarmo.telemetry`: exposes `rcarmo__telemetry__status` in Code Mode so agents
// can inspect exporter queue & health state, plus Hardware pane open/close requests. Hardware
// readings themselves stay owner-only in the pane; no agent tool returns them.

import { contribute, defineFacet, lit, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import { TelemetryStatusSchema, TelemetryWorkerReader } from "./contract.ts";
import { serveTelemetryPaneClose, TelemetryPaneCloseRequests } from "./pane-close.worker.ts";
import { telemetryPlugin } from "./plugin.ts";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveTelemetryPaneClose(host);
	contribute(host, telemetryPlugin.id("tools"), (self) => {
		const statusTool = defineTool({
			name: "rcarmo__telemetry__status",
			description:
				"Read remote Carbon TCP and VictoriaMetrics/Graphite exporter configuration, pending series, queued batches, and last flush status.",
			parameters: obj({}),
			structuredOutputSchema: TelemetryStatusSchema,
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(TelemetryWorkerReader, {})).status({}, ctx), context)),
		});

		const openPaneTool = defineTool({
			name: "rcarmo__telemetry__pane__open",
			description:
				"Open the Hardware meters side-pane beside the conversation. Readings are owner-only; sampling runs only while an owner has the pane visible.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: telemetryPlugin.id("pane"), value: "" }, ctx),
					context,
				);
				return answered({ opened: true as const });
			},
		});

		const closePaneTool = defineTool({
			name: "rcarmo__telemetry__pane__close",
			description: "Request closing any open Hardware meters side-pane tabs in this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ requested: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await chord(async (ctx) => (await ctx.get(TelemetryPaneCloseRequests, {})).close({}, ctx), context);
				return answered({ requested: true as const });
			},
		});

		const extension = defineExtension({
			name: telemetryPlugin.id("extension"),
			namespace: {
				name: "rcarmo__telemetry",
				description: "Telemetry exporter health & queue status, and Hardware meters pane controls.",
			},
			tools: [statusTool, openPaneTool, closePaneTool],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
