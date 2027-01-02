// Worker facet for `rcarmo.plan`: persists the session-scoped `SessionPlanDoc` (`<= 64 KiB`),
// serves `SessionPlan` for the web side-pane and `rcarmo.goals`, exposes the `rcarmo__plan`
// Code Mode tool suite (`plan`, `read`, `patch`, `update`, `edit`, `write`, `reset`), and
// materializes prefix-preserving plan snapshots into model context only when the checklist changes.

import {
	arr,
	BACKGROUND_CONTEXT,
	type Context,
	contribute,
	defineFacet,
	forbidden,
	int,
	invalid,
	type JsonObject,
	lit,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	str,
	union,
	until,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, conversationId, conversationKey, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import {
	admitBySessionAccess,
	chord,
	defineDoc,
	defineExtension,
	GenerationTask,
	hook,
	LiveDoc,
	type Message,
	type ToolOutcome,
	type UserMessage,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	Shows,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	applyPlanEdits,
	applyPlanPatches,
	assertPlanByteLimit,
	buildPlanSubmissionPrompt,
	buildPlanSystemInstructions,
	DEFAULT_PLAN,
	defaultSessionPlanSnapshot,
	MAX_PLAN_BYTES,
	MAX_PLAN_EDITS,
	MAX_PLAN_ITEMS,
	MAX_PLAN_PATCHES,
	normalizeStoredPlanMarkdown,
	type PlanAction,
	PlanContextEntry,
	type PlanContextEntryData,
	PlanEditBlockSchema,
	PlanItemSchema,
	type PlanMutationResult,
	PlanPatchBlockSchema,
	preparePlanArguments,
	renderPlanContextText,
	SessionPlanV2,
	type StructuredSessionPlan,
	StructuredSessionPlanSchema,
	structuredPlanDetails,
	toggleChecklistItemStatus,
	updatePlanArgsToMarkdown,
	utf8ByteLength,
} from "./contract.ts";
import { proposedOrder } from "./markdown.ts";
import { planPlugin } from "./plugin.ts";
import {
	isPlanResultRevision,
	OrderIndices,
	PLAN_NAMESPACE,
	ProposalSchema,
	proposalBasis,
	proposalSubject,
} from "./result-subject.ts";

export type StoredSessionPlan = {
	adopted: boolean;
	markdown: string;
	updatedAt: string | null;
	revision: number;
};

/** Session-scoped Durable document: survives conversation resets (`pi.reset`), compactions, and restarts. */
export const SessionPlanDoc = defineDoc<StoredSessionPlan>({
	kind: "rcarmo.plan.session",
	version: 1,
	scope: "session",
	checkpointWhen: () => true,
	initial: () => ({
		adopted: false,
		markdown: DEFAULT_PLAN,
		updatedAt: null,
		revision: 0,
	}),
});

/**
 * Upper bound on `beforeRequest` snapshot-commit retries under contention.
 * Each retry means another entry landed first; if contention persists past
 * this many attempts, skip materializing the snapshot for this request (the
 * next request retries) instead of spinning inside generation indefinitely.
 */
const MAX_PLAN_CONTEXT_COMMIT_ATTEMPTS = 8;

const PLAN_NAMESPACE_INSTRUCTIONS = [
	"Tools operate on the active session's 3-state Plan checklist (`[ ]` pending, `[-]` in_progress, `[x]` completed; <= 64 KiB; at most one `in_progress` item).",
	'Prefer `rcarmo__plan__patch` for multi-item `add | update | remove` by 1-based `index` or unique `match`, `rcarmo__plan__update` for full structured replacement, `rcarmo__plan__edit` for exact Markdown edits, or `rcarmo__plan__plan` with `action: "read" | "patch" | "update" | "edit" | "write" | "reset"`.',
	'For review without writing, call rcarmo__plan__plan with action: "propose", expectedRevision and order (2–6 consecutive 1-based task indices in proposed order). No answer is sent.',
	"Pass `expectedRevision` from your read when editing from a snapshot. On conflict, read the current plan before retrying.",
].join(" ");

function toStructuredPlan(session: string, stored: Readonly<StoredSessionPlan> | undefined): StructuredSessionPlan {
	if (!stored || !stored.adopted) {
		return structuredPlanDetails(defaultSessionPlanSnapshot(session));
	}
	return structuredPlanDetails({
		session,
		adopted: true,
		markdown: stored.markdown,
		updatedAt: stored.updatedAt,
		revision: stored.revision,
	});
}

function assertStoredSize(next: StoredSessionPlan): void {
	assertPlanByteLimit(next.markdown);
	const envelopeBytes = utf8ByteLength(JSON.stringify(next));
	if (envelopeBytes > MAX_PLAN_BYTES) {
		throw invalid("args", `plan: serialized plan (${envelopeBytes} bytes) exceeds ${MAX_PLAN_BYTES} bytes`);
	}
}

function revisionConflict(
	session: string,
	doc: Readonly<StoredSessionPlan>,
	expectedRevision: number | undefined,
	expectedMarkdown?: string,
): Extract<PlanMutationResult, { ok: false }> | undefined {
	const revision = doc.adopted ? doc.revision : 0;
	const replaced =
		expectedMarkdown !== undefined &&
		(expectedRevision === undefined || !doc.adopted || doc.markdown !== expectedMarkdown);
	if (!replaced && (expectedRevision === undefined || expectedRevision === revision)) return undefined;
	return {
		ok: false,
		conflict: true,
		current: toStructuredPlan(session, doc),
		error: replaced
			? "The reviewed Plan source changed. Review it again."
			: `Plan changed remotely (expected revision ${expectedRevision}, current is ${revision}).`,
	};
}

function replacePlan(doc: StoredSessionPlan, markdown: string): void {
	const candidate = {
		adopted: true,
		markdown,
		updatedAt: new Date().toISOString(),
		revision: (doc.adopted ? doc.revision : 0) + 1,
	};
	assertStoredSize(candidate);
	Object.assign(doc, candidate);
}

function messageHasRenderedPlanText(msg: Message, expectedText: string): boolean {
	if (msg.role !== "user" || msg.timestamp !== 0 || !Array.isArray(msg.content) || msg.content.length !== 1) {
		return false;
	}
	const part = msg.content[0];
	return part?.type === "text" && part.text === expectedText;
}

class WorkerPlanCoordinator {
	readonly #listeners = new Set<(plan: StructuredSessionPlan) => void>();

	subscribe(fn: (plan: StructuredSessionPlan) => void): () => void {
		this.#listeners.add(fn);
		return () => {
			this.#listeners.delete(fn);
		};
	}

	notify(plan: StructuredSessionPlan): void {
		for (const fn of this.#listeners) fn(plan);
	}

	async read(open: OpenHarness, session: string, ctx: Context): Promise<StructuredSessionPlan> {
		const stored = await open.durable.snapshot(SessionPlanDoc, ctx);
		return toStructuredPlan(session, stored);
	}

	async mutate(
		open: OpenHarness,
		session: string,
		options: {
			readonly expectedRevision?: number;
			readonly expectedMarkdown?: string;
			readonly transform: (baseMarkdown: string) => string;
		},
		ctx: Context,
	): Promise<PlanMutationResult> {
		const result = await open.durable.commit(async (tx): Promise<PlanMutationResult> => {
			const doc = await tx.doc(SessionPlanDoc);
			const conflict = revisionConflict(session, doc, options.expectedRevision, options.expectedMarkdown);
			if (conflict) return conflict;

			let nextMarkdown: string;
			try {
				nextMarkdown = options.transform(doc.adopted ? doc.markdown : DEFAULT_PLAN);
			} catch (err) {
				throw invalid("args", err instanceof Error ? err.message : String(err));
			}
			replacePlan(doc, nextMarkdown);

			return {
				ok: true,
				plan: toStructuredPlan(session, doc),
			};
		}, ctx);

		if (result.ok) {
			this.notify(result.plan);
		}
		return result;
	}
}

function unwrapMutationForTool(result: PlanMutationResult): StructuredSessionPlan {
	if (!result.ok) {
		throw invalid("args", result.error);
	}
	return result.plan;
}

/** Durable supplies the outcome only for a successful settled call, including after a retry. */
function mutationSubject(_args: object, outcome?: ToolOutcome): JsonObject {
	const answer = outcome?.structuredOutput;
	if (!answer || typeof answer !== "object" || Array.isArray(answer) || answer.adopted !== true) return {};
	return isPlanResultRevision(answer.revision) ? { revision: answer.revision } : {};
}

function unifiedSubject(args: object, outcome?: ToolOutcome): JsonObject {
	if (!outcome) return {};
	const { action } = preparePlanArguments(args);
	if (action === "read") return {};
	if (action === "propose") return proposalSubject(outcome.structuredOutput) ?? {};
	return mutationSubject(args, outcome);
}

import { PlanPaneCloseRequests, servePlanPaneClose } from "./pane-close.worker.ts";

export default defineFacet((host: import("@earendil-works/pi-roam/v1").FacetHost<PiRoamPrincipal>) => {
	servePlanPaneClose(host);
	const coordinator = new WorkerPlanCoordinator();

	// 1. Contribute `rcarmo__plan` Code Mode tools, static `<plan>` prompt section, and prefix-preserving `beforeRequest` hook.
	contribute(host, planPlugin.id("harness"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const session = runtime.value.session;

		const requireOpen = async (ctx: Context): Promise<OpenHarness> =>
			(await until(harness, (v) => v !== undefined && !v.closing, ctx))!;

		const executeUnifiedAction = async (
			rawArgs: Record<string, unknown>,
			ctx: Context,
		): Promise<StructuredSessionPlan> => {
			let prepared: Record<string, unknown>;
			try {
				prepared = preparePlanArguments(rawArgs);
			} catch (err) {
				throw invalid("args", err instanceof Error ? err.message : String(err));
			}
			const action = prepared.action as PlanAction;
			const expectedRevision = typeof prepared.expectedRevision === "number" ? prepared.expectedRevision : undefined;
			const open = await requireOpen(ctx);

			if (action === "read") {
				return coordinator.read(open, session, ctx);
			}
			if (action === "reset") {
				return unwrapMutationForTool(
					await coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: () => DEFAULT_PLAN,
						},
						ctx,
					),
				);
			}
			if (action === "update") {
				return unwrapMutationForTool(
					await coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: () => updatePlanArgsToMarkdown(prepared),
						},
						ctx,
					),
				);
			}
			if (action === "patch") {
				return unwrapMutationForTool(
					await coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: (base) => applyPlanPatches(base, prepared.patches),
						},
						ctx,
					),
				);
			}
			if (action === "edit") {
				return unwrapMutationForTool(
					await coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: (base) => applyPlanEdits(base, prepared.edits),
						},
						ctx,
					),
				);
			}
			if (action === "write") {
				if (typeof prepared.markdown !== "string") {
					throw invalid("args", "plan action=write requires a markdown string.");
				}
				const md = prepared.markdown;
				return unwrapMutationForTool(
					await coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: () => normalizeStoredPlanMarkdown(md),
						},
						ctx,
					),
				);
			}
			throw invalid("args", `Unsupported plan action ${JSON.stringify(action)}.`);
		};

		const unifiedPlanTool = defineTool({
			name: `${PLAN_NAMESPACE}__plan`,
			subject: unifiedSubject,
			description:
				"Read or mutate the current session's 3-state Plan checklist (`action`: `read`/`get`, `propose`, `patch`, `update`, `edit`, `write`/`set`, or `reset`). Normalizes at most one `in_progress` (`[-]`) item. propose: offer an order for private review only, no write or reply. Pass only expectedRevision and order, e.g. [3,2] to swap tasks 2 and 3. Use 2–6 consecutive unique top-level dash tasks without notes, each title up to 120 characters.",
			parameters: obj({
				order: opt(OrderIndices),
				action: opt(oneOf("read", "get", "propose", "patch", "update", "edit", "write", "set", "reset")),
				explanation: opt(str({ max: MAX_PLAN_BYTES })),
				plan: opt(arr(PlanItemSchema, { max: MAX_PLAN_ITEMS })),
				markdown: opt(str({ max: MAX_PLAN_BYTES })),
				edits: opt(arr(PlanEditBlockSchema, { min: 1, max: MAX_PLAN_EDITS })),
				oldText: opt(str({ max: MAX_PLAN_BYTES })),
				newText: opt(str({ max: MAX_PLAN_BYTES })),
				patches: opt(arr(PlanPatchBlockSchema, { min: 1, max: MAX_PLAN_PATCHES })),
				expectedRevision: opt(int({ min: 0 })),
			}),
			structuredOutputSchema: union([StructuredSessionPlanSchema, ProposalSchema]),
			execute: async (args, api, context) => {
				if (args.action !== "propose") {
					if (args.order !== undefined) throw invalid("args", "order requires action=propose.");
					return answered(await executeUnifiedAction(args as Record<string, unknown>, context));
				}
				const { expectedRevision, order } = args;
				if (!isPlanResultRevision(expectedRevision) || !order || Object.keys(args).length !== 3)
					throw invalid("args", "Pass only action=propose, expectedRevision and order.");
				const plan = await coordinator.read(await requireOpen(context), session, context);
				if (!plan.adopted || plan.revision !== expectedRevision)
					throw invalid("args", "The saved plan changed. Read it again before proposing an order.");
				if (!proposedOrder(plan.markdown, order))
					throw invalid("args", "Provide a permutation of 2–6 consecutive, distinct, single-line dash tasks.");
				const conversation = conversationKey(api.conversationId);
				return answered({
					revision: expectedRevision,
					conversation,
					order,
					basis: await proposalBasis(plan, conversation, order),
				});
			},
		});

		const readTool = defineTool({
			name: `${PLAN_NAMESPACE}__read`,
			description:
				"Reads the active session's Plan checklist Markdown and structured `{ explanation, plan }` items.",
			parameters: obj({}),
			structuredOutputSchema: StructuredSessionPlanSchema,
			replay: "safe",
			execute: async (_args, _api, context) => {
				const open = await requireOpen(context);
				return answered(await coordinator.read(open, session, context));
			},
		});

		const patchTool = defineTool({
			name: `${PLAN_NAMESPACE}__patch`,
			subject: mutationSubject,
			description:
				"Applies batch `patches` (`add`, `update`, or `remove`) to the session's Plan checklist by 1-based `index` or unique `match`, normalizing at most one `in_progress` item.",
			parameters: obj({
				patches: arr(PlanPatchBlockSchema, { min: 1, max: MAX_PLAN_PATCHES }),
				expectedRevision: opt(int({ min: 0 })),
			}),
			structuredOutputSchema: StructuredSessionPlanSchema,
			execute: async ({ patches, expectedRevision }, _api, context) =>
				answered(await executeUnifiedAction({ action: "patch", patches, expectedRevision }, context)),
		});

		const updateTool = defineTool({
			name: `${PLAN_NAMESPACE}__update`,
			subject: mutationSubject,
			description:
				"Replaces the session's Plan checklist with structured `{ explanation?, plan: [{ step, status }] }` items (`pending`, `in_progress`, or `completed`; at most one `in_progress`).",
			parameters: obj({
				explanation: opt(str({ max: MAX_PLAN_BYTES })),
				plan: arr(PlanItemSchema, { max: MAX_PLAN_ITEMS }),
				expectedRevision: opt(int({ min: 0 })),
			}),
			structuredOutputSchema: StructuredSessionPlanSchema,
			execute: async ({ explanation, plan, expectedRevision }, _api, context) =>
				answered(await executeUnifiedAction({ action: "update", explanation, plan, expectedRevision }, context)),
		});

		const editTool = defineTool({
			name: `${PLAN_NAMESPACE}__edit`,
			subject: mutationSubject,
			description:
				"Applies atomic exact-text `edits` (`replace`, `delete`, `insert_after`, `insert_before`, `append`, `prepend`) to the session's Plan Markdown.",
			parameters: obj({
				edits: opt(arr(PlanEditBlockSchema, { min: 1, max: MAX_PLAN_EDITS })),
				oldText: opt(str({ max: MAX_PLAN_BYTES })),
				newText: opt(str({ max: MAX_PLAN_BYTES })),
				expectedRevision: opt(int({ min: 0 })),
			}),
			structuredOutputSchema: StructuredSessionPlanSchema,
			execute: async ({ edits, oldText, newText, expectedRevision }, _api, context) =>
				answered(
					await executeUnifiedAction({ action: "edit", edits, oldText, newText, expectedRevision }, context),
				),
		});

		const writeTool = defineTool({
			name: `${PLAN_NAMESPACE}__write`,
			subject: mutationSubject,
			description:
				"Replaces the session's whole Plan Markdown checklist (normalized with at most one `[-]` in-progress item; <= 64 KiB).",
			parameters: obj({
				markdown: str({ max: MAX_PLAN_BYTES }),
				expectedRevision: opt(int({ min: 0 })),
			}),
			structuredOutputSchema: StructuredSessionPlanSchema,
			execute: async ({ markdown, expectedRevision }, _api, context) =>
				answered(await executeUnifiedAction({ action: "write", markdown, expectedRevision }, context)),
		});

		const resetTool = defineTool({
			name: `${PLAN_NAMESPACE}__reset`,
			subject: mutationSubject,
			description: "Resets the session's Plan checklist back to the default 5-item checklist.",
			parameters: obj({
				expectedRevision: opt(int({ min: 0 })),
			}),
			structuredOutputSchema: StructuredSessionPlanSchema,
			execute: async ({ expectedRevision }, _api, context) =>
				answered(await executeUnifiedAction({ action: "reset", expectedRevision }, context)),
		});

		const openPaneTool = defineTool({
			name: `${PLAN_NAMESPACE}__pane__open`,
			description: "Open the Plan checklist side-pane beside the conversation for everyone viewing this session.",
			parameters: obj({ conversation: opt(ConversationKey) }),
			structuredOutputSchema: obj({ opened: lit(true) }),
			replay: "safe",
			execute: async ({ conversation }, _api, context) => {
				await chord(
					async (ctx) =>
						(await ctx.get(Shows, {})).showPart({ part: planPlugin.id("pane"), value: conversation ?? "" }, ctx),
					context,
				);
				return answered({ opened: true as const });
			},
		});

		const closePaneTool = defineTool({
			name: `${PLAN_NAMESPACE}__pane__close`,
			description: "Request that viewers of this session close their Plan pane, leaving unsaved edits open.",
			parameters: obj({}),
			structuredOutputSchema: obj({ closed: lit(true) }),
			replay: "unsafe",
			execute: async (_args, _api, context) => {
				await chord(async (ctx) => (await ctx.get(PlanPaneCloseRequests, {})).close({}, ctx), context);
				return answered({ closed: true as const });
			},
		});

		const extension = defineExtension({
			name: planPlugin.id("agent"),
			namespace: {
				name: PLAN_NAMESPACE,
				description:
					"Session plan: read, patch, update, edit, write, reset, and open or close the active session's 3-state checklist pane.",
				instructions: PLAN_NAMESPACE_INSTRUCTIONS,
			},
			tools: [
				unifiedPlanTool,
				readTool,
				patchTool,
				updateTool,
				editTool,
				writeTool,
				resetTool,
				openPaneTool,
				closePaneTool,
			],
			sections: [
				{
					key: "plan",
					render: () => buildPlanSystemInstructions(),
				},
			],
			hooks: [
				hook(GenerationTask, {
					async beforeRequest(request, api, context) {
						const stored = await api.snapshot(SessionPlanDoc, context);
						if (!stored || !stored.adopted) return undefined;

						const open = harness.value;
						if (!open || open.closing) return undefined;

						const renderedText = renderPlanContextText(stored.markdown);
						const conv = await open.durable.conversation(api.conversationId, context);
						if (!conv) return undefined;

						const snapshotMessage: UserMessage = {
							role: "user",
							content: [{ type: "text", text: renderedText }],
							timestamp: 0,
						};
						const data: PlanContextEntryData = { revision: stored.revision, markdown: stored.markdown };

						// Only the last visible Plan contribution counts. An older match can precede a
						// different plan (A → B → A), and raw history includes omitted and pre-reset entries.
						for (let attempt = 0; attempt < MAX_PLAN_CONTEXT_COMMIT_ATTEMPTS; attempt += 1) {
							const view = await conv.context(context);
							const index = view.entries.findLastIndex(
								(entry, i) => entry.kind === PlanContextEntry.kind && view.contributions[i]!.length > 0,
							);
							const latest = view.contributions[index]?.[0];
							if (latest && messageHasRenderedPlanText(latest, renderedText)) return undefined;

							// The head marker precedes any retained entries in the view, even when newer.
							const tail = Math.max(view.head?.id ?? 0, view.entries.at(-1)?.id ?? 0);
							const result = await conv.commit(async (tx) => {
								const task = await tx.task(api.taskId);
								const live = await tx.doc(LiveDoc, api.conversationId);
								if (
									!task ||
									task.abortRequested ||
									task.state.status === "terminal" ||
									live.run?.taskId !== api.taskId
								)
									return "inactive";
								if ((await tx.latestEntryId(api.conversationId)) !== tail) return "retry";
								await tx.appendEntry(api.conversationId, {
									kind: PlanContextEntry.kind,
									data,
									model: [snapshotMessage],
								});
								return "appended";
							}, context);
							if (result === "retry") continue;
							if (result === "inactive") return undefined;
							// Durable froze this request before the hook. Mirror only the committed suffix.
							return { messages: [...request.messages, snapshotMessage] };
						}
						// Contention outlasted the retry cap: skip the snapshot for this
						// request rather than spin; the next request materializes it.
						return undefined;
					},
				}),
			],
		});

		self.contribute(HarnessPlugins, [extension]);
	});

	// 2. Serve `SessionPlan` on the session worker (`admitBySessionAccess` for RBAC `read` vs `send` ticks).
	host.serve(
		SessionPlanV2,
		(params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const session = params.session;
			const planCell = self.writable<StructuredSessionPlan>(
				structuredPlanDetails(defaultSessionPlanSnapshot(session)),
			);

			// A delayed snapshot read must not undo an update already published by a commit.
			// A same-revision snapshot with different content (a recreated document) still wins.
			const publishPlan = (next: StructuredSessionPlan) => {
				const current = planCell.value;
				if (
					next.revision > current.revision ||
					(next.revision === current.revision &&
						(next.markdown !== current.markdown ||
							next.adopted !== current.adopted ||
							next.updatedAt !== current.updatedAt))
				) {
					planCell.set(next);
				}
			};
			const refreshPlan = async (open: OpenHarness, ctx: Context) => {
				const before = planCell.value;
				const snap = await coordinator.read(open, session, ctx);
				// Don't overwrite a replacement published while this snapshot was in flight.
				if (
					harness.value === open &&
					!open.closing &&
					(planCell.value === before || snap.revision > planCell.value.revision)
				)
					publishPlan(snap);
				return snap;
			};
			self.onLive(async (ctx) => {
				const unsub = coordinator.subscribe(publishPlan);
				const syncFromOpen = async (open: OpenHarness | undefined) => {
					if (!open || open.closing) return;
					try {
						await refreshPlan(open, BACKGROUND_CONTEXT);
					} catch {
						// Ignore transient close races.
					}
				};

				const watch = await harness.watch(ctx).catch((error) => {
					unsub();
					throw error;
				});
				try {
					watch.start(async () => syncFromOpen(harness.value));
					await syncFromOpen(harness.value);
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) {
							resolve();
							return;
						}
						ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					unsub();
					await watch.stop();
				}
			});

			const requireOpen = async (ctx: Context): Promise<OpenHarness> =>
				(await until(harness, (v) => v !== undefined && !v.closing, ctx))!;

			return {
				plan: () => self.derive([planCell], ([current]) => current),
				readPlan: async (_args, ctx) => {
					const open = await requireOpen(ctx);
					return refreshPlan(open, ctx);
				},
				write: async ({ markdown, expectedRevision, expectedMarkdown }, ctx) => {
					const open = await requireOpen(ctx);
					const result = await coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							...(expectedMarkdown !== undefined ? { expectedMarkdown } : {}),
							transform: () => normalizeStoredPlanMarkdown(markdown),
						},
						ctx,
					);
					// A replaced document may have bypassed the live watch. Re-read rather than publish a late conflict.
					if (!result.ok && expectedMarkdown !== undefined) await refreshPlan(open, ctx);
					return result;
				},
				edit: async ({ edits, expectedRevision }, ctx) => {
					const open = await requireOpen(ctx);
					return coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: (base) => applyPlanEdits(base, edits),
						},
						ctx,
					);
				},
				patch: async ({ patches, expectedRevision }, ctx) => {
					const open = await requireOpen(ctx);
					return coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: (base) => applyPlanPatches(base, patches),
						},
						ctx,
					);
				},
				update: async ({ explanation, plan, expectedRevision }, ctx) => {
					const open = await requireOpen(ctx);
					return coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: () => updatePlanArgsToMarkdown({ explanation, plan }),
						},
						ctx,
					);
				},
				toggle: async ({ index, status, expectedRevision }, ctx) => {
					const open = await requireOpen(ctx);
					return coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: (base) => toggleChecklistItemStatus(base, index, status),
						},
						ctx,
					);
				},
				reset: async ({ expectedRevision }, ctx) => {
					const open = await requireOpen(ctx);
					return coordinator.mutate(
						open,
						session,
						{
							...(expectedRevision !== undefined ? { expectedRevision } : {}),
							transform: () => DEFAULT_PLAN,
						},
						ctx,
					);
				},
				submit: async ({ conversation, markdown, expectedRevision, expectedMarkdown, requestId }, ctx) => {
					const principal = ctx.principal;
					if (principal?.kind !== "person") {
						throw forbidden("rcarmo.plan: only a signed-in person may submit the plan prompt");
					}
					const open = await requireOpen(ctx);
					await open.ready(ctx);
					const convId = conversationId(conversation);
					const conv = await open.durable.conversation(convId, ctx);
					const noConversation = () => invalid("args", `rcarmo.plan: conversation ${conversation} does not exist`);
					if (!conv) throw noConversation();

					// Fence the saved checklist and the input in the same commit, so a failed placement
					// cannot publish a draft and a concurrent edit cannot slip between check and send.
					const id = `rcarmo.plan:${principal.person}:${requestId}`;
					const result = await conv.commit(async (tx): Promise<PlanMutationResult> => {
						if (open.closing) throw forbidden("rcarmo.plan: this session's work ended");
						const doc = await tx.doc(SessionPlanDoc);
						if (await tx.submissionByRequest(convId, id))
							return { ok: true, plan: toStructuredPlan(session, doc) };
						if (!(await tx.conversation(convId))) throw noConversation();

						const conflict = revisionConflict(session, doc, expectedRevision, expectedMarkdown);
						if (conflict) return conflict;
						const saved = doc.adopted ? doc.markdown : DEFAULT_PLAN;
						let nextMarkdown: string;
						try {
							nextMarkdown = markdown === undefined ? saved : normalizeStoredPlanMarkdown(markdown);
						} catch (err) {
							throw invalid("args", err instanceof Error ? err.message : String(err));
						}
						if (!nextMarkdown.trim()) throw invalid("args", "Plan is empty.");
						if (!doc.adopted || nextMarkdown !== saved) replacePlan(doc, nextMarkdown);

						const draft = inputDraft(
							{ kind: "person", person: principal.person, name: principal.name },
							buildPlanSubmissionPrompt(nextMarkdown),
							[],
						);
						await conv.admit(tx, { ...draft, whenBusy: "steer", requestId: id });
						return { ok: true, plan: toStructuredPlan(session, doc) };
					}, ctx);
					if (result.ok) coordinator.notify(result.plan);
					else if (expectedMarkdown !== undefined) await refreshPlan(open, ctx);
					return result;
				},
			};
		},
		{
			admit: admitBySessionAccess(SessionPlanV2),
			// Chord validates v1 calls against the released schema before forwarding them.
			accepts: { 1: { methods: { write: { args: (old) => old }, submit: { args: (old) => old } } } },
		},
	);
});
