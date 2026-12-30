// Worker facet for `viperfx.dreamwiki`: captures each assistant reply as a signal (the `afterResponse` hook, mirroring
// Dream) and exposes the `viperfx__dreamwiki` Code Mode tools — "consolidate now" (runs the deterministic pipeline on
// demand and returns the produced Markdown note) and "status". In Milestone 1 "consolidate now" returns/logs the note
// but does NOT write it to the wiki.

import {
	BACKGROUND_CONTEXT,
	bool,
	contribute,
	defineFacet,
	type FacetHost,
	obj,
	opt,
	type PiRoamPrincipal,
	str,
} from "@earendil-works/pi-roam/v1";
import {
	type AssistantMessage,
	chord,
	defineExtension,
	GenerationTask,
	hook,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { ConsolidationResultSchema, DreamwikiService, StatusSchema } from "./contract.ts";
import { dreamwikiPlugin } from "./plugin.ts";

/** The longest excerpt kept per reply — a cheap, bounded fingerprint of the turn (mirrors Dream's 600). */
const MAX_EXCERPT = 600;

/** The assistant message's text blocks, joined and capped: the signal captured for the turn. */
function excerptOf(message: AssistantMessage): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
	}
	return parts.join(" ").slice(0, MAX_EXCERPT);
}

export default defineFacet((host: FacetHost<PiRoamPrincipal>) => {
	contribute(host, dreamwikiPlugin.id("harness"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const session = runtime.value.session;

		const consolidateTool = defineTool({
			name: "viperfx__dreamwiki__consolidate",
			description:
				"Run memory consolidation now and return the produced dated Markdown journal note. Groups the day's captured session signals and (when a synthesis model is configured) rewrites them into a durable memory entry. In this version the note is RETURNED, not written to the wiki. Give `day` (`YYYY-MM-DD`, UTC) to consolidate a specific day; defaults to today.",
			parameters: obj({ day: opt(str({ min: 10, max: 10 })), force: opt(bool()) }),
			structuredOutputSchema: ConsolidationResultSchema,
			replay: "unsafe",
			execute: async ({ day, force }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(DreamwikiService, {})).consolidate(
								{
									trigger: "manual",
									...(day !== undefined ? { day } : {}),
									...(force !== undefined ? { force } : {}),
								},
								ctx,
							),
						context,
					),
				),
		});

		const statusTool = defineTool({
			name: "viperfx__dreamwiki__status",
			description:
				"Read memory consolidation status: pending (un-consolidated) signals, the last consolidation time, and whether model synthesis is configured. Recall of past memories is left to Hindsight (`search`) and the wiki (`search_notes`), not this plugin.",
			parameters: obj({}),
			structuredOutputSchema: StatusSchema,
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(DreamwikiService, {})).status({}, ctx), context)),
		});

		const extension = defineExtension({
			name: dreamwikiPlugin.id("extension"),
			namespace: {
				name: "viperfx__dreamwiki",
				description:
					"Dream-style memory consolidation: run a consolidation now (returns the dated Markdown journal note) or read status. Capture of session signals is automatic; recall is left to Hindsight and the wiki.",
			},
			tools: [consolidateTool, statusTool],
			hooks: [
				hook(GenerationTask, {
					afterResponse(message) {
						const excerpt = excerptOf(message);
						if (!excerpt) return;
						void runtime.value.host
							.root(
								async (ctx) => (await ctx.get(DreamwikiService, {})).recordSignal({ session, excerpt }, ctx),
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
