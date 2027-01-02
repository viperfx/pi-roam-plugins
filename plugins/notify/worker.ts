// Worker facet for `rcarmo.notify`: exposes `rcarmo__notify__push__send`, `rcarmo__notify__status`,
// `rcarmo__notify__pane__open`, and `rcarmo__notify__pane__close` in Code Mode, and watches session turn completion / failure transitions.

import {
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	contribute,
	defineFacet,
	lit,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
} from "@earendil-works/pi-roam/v1";
import {
	AssistantEntry,
	chord,
	defineExtension,
	GenerationTask,
	hook,
	type RunEnd,
	type RunEndApi,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, Shows } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	NotifyDeliveryRecordSchema,
	NotifyPrioritySchema,
	NotifyPublicStatusSchema,
	NotifyWorkerGateway,
} from "./contract.ts";
import { NotifyPaneCloseRequests, serveNotifyPaneClose } from "./pane-close.worker.ts";
import { notifyPlugin } from "./plugin.ts";

/** Ends that are not a failure: the operator stopped or reset the run, there was nothing to do, or it may be continued. */
const QUIET_ENDS = ["aborted", "reset", "nothing_to_answer", "turn_limit"] as const;

type UnansweredReason = Extract<RunEnd, { readonly kind: "unanswered" }>["reason"];

function safeFailureSummary(reason: UnansweredReason): string {
	switch (reason) {
		case "faulted":
			return "Generation failed: an internal task failed.";
		case "interrupted":
			return "Generation failed: the host stopped while the model was answering.";
		case "model_error":
			return "Generation failed: the model could not answer.";
		case "no_model":
			return "Generation failed: no model is configured.";
		case "orphaned":
			return "Generation failed: a required task became unavailable.";
		case "restart_limit":
			return "Generation failed: the restart limit was reached.";
		case "aborted":
		case "reset":
		case "nothing_to_answer":
		case "turn_limit":
			return "Generation did not complete.";
	}
}

/** The alert for a finished run, or `null` when it deserves none. */
export async function runTransition(
	end: RunEnd,
	api: Pick<RunEndApi, "entry">,
	context: Context,
): Promise<{ readonly kind: "completed" | "failed"; readonly summary: string } | null> {
	if (end.kind === "unanswered") {
		if (QUIET_ENDS.some((reason) => reason === end.reason)) return null;
		if (end.reason === "model_error" && end.detail && end.last) {
			const final = await api.entry(AssistantEntry, end.last, context);
			const message = final?.byTaskId === end.taskId ? final.model?.[0] : undefined;
			if (message?.role === "assistant" && message.stopReason === "error" && message.errorMessage === end.detail) {
				return { kind: "failed", summary: end.detail.slice(0, 300) || safeFailureSummary("model_error") };
			}
		}
		return { kind: "failed", summary: safeFailureSummary(end.reason) };
	}
	// A cut answer did not finish all of its post-answer work. It is not a reliable completion notification.
	if (end.cut !== undefined || end.reason !== "answer") return null;
	const answer = (await api.entry(AssistantEntry, end.answer, context))?.model?.[0];
	if (answer?.role !== "assistant" || answer.stopReason !== "stop") return null;
	const text = answer.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text.trim())
		.join(" ")
		.slice(0, 240);
	return { kind: "completed", summary: text || "Turn completed." };
}

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	serveNotifyPaneClose(host);
	contribute(host, notifyPlugin.id("harness"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = runtime.value.session;

		const pushSendTool = defineTool({
			name: "rcarmo__notify__push__send",
			description:
				"Send an operator notification via configured Pushover and HTTPS Web Push / webhook channels (`priority`: `'low' | 'normal' | 'high'`, `force: true` bypasses quiet hours).",
			parameters: obj({
				title: opt(str({ min: 1, max: 160 })),
				message: str({ min: 1, max: 2000 }),
				priority: opt(NotifyPrioritySchema),
				force: opt(bool()),
			}),
			structuredOutputSchema: obj({ delivery: NotifyDeliveryRecordSchema }),
			execute: async ({ title, message, priority, force }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(NotifyWorkerGateway, {})).sendPush(
								{
									session,
									...(title !== undefined ? { title } : {}),
									message,
									...(priority !== undefined ? { priority } : {}),
									...(force !== undefined ? { force } : {}),
								},
								ctx,
							),
						context,
					),
				),
		});

		const statusTool = defineTool({
			name: "rcarmo__notify__status",
			description:
				"Read configured notification channels (boolean flags & masked hints), trigger rules, Markdown stripping, quiet hours, and recent deliveries for this session.",
			parameters: obj({}),
			structuredOutputSchema: NotifyPublicStatusSchema,
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(NotifyWorkerGateway, {})).status({}, ctx), context)),
		});

		const openPaneTool = defineTool({
			name: "rcarmo__notify__pane__open",
			description:
				"Open the Notify viewer side-pane beside the conversation to inspect recent notification deliveries.",
			parameters: obj({}),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async (_args, _api, context) => {
				await chord(
					async (ctx) => (await ctx.get(Shows, {})).showPart({ part: notifyPlugin.id("pane"), value: "" }, ctx),
					context,
				);
				return answered({ opened: true as const });
			},
		});

		const closePaneTool = defineTool({
			name: "rcarmo__notify__pane__close",
			description: "Close any open Notify viewer side-pane tabs in this session.",
			parameters: obj({}),
			structuredOutputSchema: obj({ closed: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await chord(async (ctx) => (await ctx.get(NotifyPaneCloseRequests, {})).close({}, ctx), context);
				return answered({ closed: true as const });
			},
		});

		const extension = defineExtension({
			name: notifyPlugin.id("extension"),
			namespace: {
				name: "rcarmo__notify",
				description:
					"Operator notifications (Pushover & Web Push / webhooks): send nudges, inspect channel/quiet-hour status, and open or close the Notify pane.",
			},
			tools: [pushSendTool, statusTool, openPaneTool, closePaneTool],
			hooks: [
				hook(GenerationTask, {
					// Report how the run ended, not each model response: a response that fails may be retried and succeed.
					async onRunEnd(end, api, context) {
						const transition = await runTransition(end, api, context);
						if (!transition) return;
						await runtime.value.host
							.root(
								async (ctx) =>
									(await ctx.get(NotifyWorkerGateway, {})).reportTransition({ session, ...transition }, ctx),
								BACKGROUND_CONTEXT,
							)
							.catch(() => {});
					},
				}),
			],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
