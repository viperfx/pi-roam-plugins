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
	CompactionTask,
	type ConversationId,
	chord,
	defineExtension,
	GenerationTask,
	hook,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { ConsolidationResultSchema, DreamwikiService, type RecallConfig, StatusSchema } from "./contract.ts";
import { dreamwikiPlugin } from "./plugin.ts";
import { searchKnowledgeBank } from "./src/recall-client.ts";
import { readApiKey } from "./src/recall-config.ts";
import {
	attachInjections,
	type InjectionState,
	messagePromptKey,
	pruneInjectionBlocks,
	resetOnCompaction,
	safeRecallBlock,
	shouldRequery,
	stateFor,
	userMessageText,
} from "./src/recall-inject.ts";

/** The longest excerpt kept per reply — a cheap, bounded fingerprint of the turn (mirrors Dream's 600). */
const MAX_EXCERPT = 600;

/** How long the worker caches the stored recall config before re-reading it from the service (one remote per minute). */
const RECALL_CONFIG_TTL_MS = 60_000;
/** Newest-first Durable entries fetched to match the request's user message to its original person-typed text. */
const ENTRY_LOOKUP = 128;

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
				"Run memory consolidation now. Groups the day's captured session signals and (when a synthesis model is configured) rewrites them into a durable dated Markdown journal note, then hands it to the configured target session's agent to write to the wiki as `journal-YYYY-MM-DD`. Returns the produced note and `delivery` (delivered / no_target / dry_run / failed). Give `day` (`YYYY-MM-DD`, America/Toronto) for a specific day (defaults to today in America/Toronto); `dryRun: true` to only produce the note without writing it.",
			parameters: obj({ day: opt(str({ min: 10, max: 10 })), force: opt(bool()), dryRun: opt(bool()) }),
			structuredOutputSchema: ConsolidationResultSchema,
			replay: "unsafe",
			execute: async ({ day, force, dryRun }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(DreamwikiService, {})).consolidate(
								{
									trigger: "manual",
									deliver: dryRun !== true,
									...(day !== undefined ? { day } : {}),
									...(force !== undefined ? { force } : {}),
								},
								ctx,
							),
						context,
					),
				),
		});

		const confirmWriteTool = defineTool({
			name: "viperfx__dreamwiki__confirm_write",
			description:
				"Report the outcome of a Dream Wiki memory-write task. Call this ONLY when you were asked to store a `journal-*` note in the wiki, with the `pendingId` from that request: `ok: true` once the wiki write succeeded, or `ok: false` with a short `detail` if it failed. Do not call it otherwise.",
			parameters: obj({ pendingId: str({ min: 1, max: 200 }), ok: bool(), detail: opt(str({ max: 2000 })) }),
			structuredOutputSchema: obj({ confirmed: bool() }),
			replay: "unsafe",
			execute: async ({ pendingId, ok, detail }, _api, context) =>
				answered(
					await chord(
						async (ctx) =>
							(await ctx.get(DreamwikiService, {})).confirmWrite(
								{ pendingId, ok, ...(detail !== undefined ? { detail } : {}) },
								ctx,
							),
						context,
					),
				),
		});

		const statusTool = defineTool({
			name: "viperfx__dreamwiki__status",
			description:
				"Read memory consolidation status: pending (un-consolidated) signals, the last consolidation time, whether model synthesis is configured, and whether recall auto-inject is enabled. When recall is on, relevant wiki passages are injected into your turns automatically; you can also recall explicitly via Hindsight (`search`) and the wiki (`search_notes`).",
			parameters: obj({}),
			structuredOutputSchema: StatusSchema,
			replay: "safe",
			execute: async (_args, _api, context) =>
				answered(await chord(async (ctx) => (await ctx.get(DreamwikiService, {})).status({}, ctx), context)),
		});

		// Recall (read-half): per-conversation request-local injection state, plus a short-lived cache of the stored
		// recall config so the inject hook makes at most one service read per minute. Reset state on compaction.
		const recallStates = new Map<ConversationId, InjectionState>();
		let cachedRecall: { atMs: number; cfg: RecallConfig } | undefined;
		const recallConfig = async (context: Parameters<typeof runtime.value.host.root>[1]): Promise<RecallConfig> => {
			const now = Date.now();
			if (cachedRecall && now - cachedRecall.atMs < RECALL_CONFIG_TTL_MS) return cachedRecall.cfg;
			const cfg = await runtime.value.host.root(
				async (ctx) => (await ctx.get(DreamwikiService, {})).recallConfig({}, ctx),
				context,
			);
			cachedRecall = { atMs: now, cfg };
			return cfg;
		};

		const extension = defineExtension({
			name: dreamwikiPlugin.id("extension"),
			namespace: {
				name: "viperfx__dreamwiki",
				description:
					"Dream-style memory consolidation: run a consolidation now (produces the dated journal note and writes it to the wiki via the target session), report a memory-write outcome (confirm_write), or read status. Capture of session signals is automatic; when recall is enabled, relevant wiki passages are auto-injected into turns (read-only, from Hindsight).",
			},
			tools: [consolidateTool, confirmWriteTool, statusTool],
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
					// Recall inject: before a user turn, cadence-gated, query the wiki-kb and prepend an untrusted recall
					// block to THIS request only (never to history). Fail open: any error/timeout/disabled => inject nothing.
					async beforeRequest({ messages }, api, context) {
						const id = api.conversationId;
						try {
							const cfg = await recallConfig(context);
							if (!cfg.enabled) {
								recallStates.delete(id);
								return undefined;
							}
							const state = stateFor(recallStates, id);
							const latest = messages.findLast((message) => message.role === "user");
							if (latest && latest.role === "user") {
								const latestKey = messagePromptKey(latest);
								if (state.lastPromptKey !== latestKey) {
									const turn = ++state.turns;
									state.lastPromptKey = latestKey;
									if (shouldRequery(state, turn, cfg.everyTurns)) {
										const page = await api.entries({ order: "descending" }, ENTRY_LOOKUP, undefined, context);
										const prompt = userMessageText(latest, page.items);
										const apiKey = prompt ? readApiKey(cfg.apiKeyPath, cfg.apiKeyEnv) : undefined;
										if (prompt && apiKey) {
											const block = await safeRecallBlock(
												prompt,
												(query) =>
													searchKnowledgeBank({
														serverUrl: cfg.serverUrl,
														bank: cfg.bank,
														query,
														budget: cfg.budget,
														maxTokens: cfg.maxTokens,
														apiKey,
														timeoutMs: cfg.timeoutMs,
													}),
												{ maxResults: cfg.maxResults, maxTokens: cfg.maxTokens },
											);
											if (block) {
												state.blocks.set(latestKey, block);
												state.injectedAtTurn = turn;
											}
										}
									}
								}
							}
							pruneInjectionBlocks(state, messages);
							if (context.abortSignal?.aborted) return undefined;
							return state.blocks.size ? { messages: attachInjections(messages, state.blocks) } : undefined;
						} catch (error) {
							// Recall is best-effort: a failure is local to the hook; the model gets the unmodified request.
							console.warn(
								`[viperfx.dreamwiki] recall inject failed: ${error instanceof Error ? error.message : String(error)}`,
							);
							return undefined;
						}
					},
				}),
				hook(CompactionTask, {
					beforeCompact(_compaction, api) {
						resetOnCompaction(recallStates, api.conversationId);
						return undefined;
					},
				}),
			],
		});

		self.contribute(HarnessPlugins, [extension]);
	});
});
