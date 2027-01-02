// Shared contract, schemas, preferences, and worker remote for `rcarmo.plan`.

import { bool, evolve, int, obj, opt, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { MAX_PLAN_BYTES, SessionPlan } from "../../shared/plan-contract.ts";
import { DEFAULT_PLAN, type SessionPlanSnapshot } from "./markdown.ts";
import { planPlugin } from "./plugin.ts";

export {
	applyPlanEdits,
	applyPlanPatches,
	assertPlanByteLimit,
	buildPlanSubmissionPrompt,
	buildPlanSystemInstructions,
	DEFAULT_PLAN,
	MAX_PLAN_BYTES,
	MAX_PLAN_EDITS,
	MAX_PLAN_ITEMS,
	MAX_PLAN_PATCHES,
	MAX_PLAN_STEP_CHARS,
	normalizePlanStatus,
	normalizeStoredPlanMarkdown,
	normalizeUpdatePlanArgs,
	type PlanAction,
	type PlanEditBlock,
	type PlanEditOperation,
	type PlanItem,
	type PlanItemStatus,
	type PlanPatchBlock,
	type PlanPatchOperation,
	type PlanPatchPosition,
	type PlanProgressSummary,
	parsePlanChecklist,
	parsePlanMarkdown,
	preparePlanArguments,
	renderPlanContextText,
	type SessionPlanSnapshot,
	type StructuredSessionPlan,
	structuredPlanDetails,
	summarisePlan,
	toggleChecklistItemStatus,
	type UpdatePlanArgs,
	updatePlanArgsToMarkdown,
	utf8ByteLength,
} from "./markdown.ts";
export { messages } from "./messages.ts";

/** Personal preference toggling whether Plan appears in session `+` menus and the command palette. */
export const PlanPanePreference = planPlugin.preference<boolean>("plan-pane", {
	version: 1,
	schema: bool(),
	default: true,
});

export type PlanContextEntryData = {
	readonly revision: number;
	readonly markdown: string;
};

/** Hidden Durable entry kind materialized into model context only when the session checklist changes. */
export const PlanContextEntry = planPlugin.entry<PlanContextEntryData>("context");

export {
	PlanEditBlockSchema,
	PlanEditOperationSchema,
	PlanItemSchema,
	PlanItemStatusSchema,
	type PlanMutationResult,
	PlanMutationResultSchema,
	PlanPatchBlockSchema,
	PlanPatchOperationSchema,
	PlanPatchPositionSchema,
	SessionPlan,
	StructuredSessionPlanSchema,
} from "../../shared/plan-contract.ts";

// Keep SessionPlan v1 intact for older panes and Goals. Only the two publication arguments change.
// Never downgrade a guarded request to v1: it cannot compare the reviewed source.
const guard = {
	expectedRevision: opt(int({ min: 0 })),
	expectedMarkdown: opt(str({ max: MAX_PLAN_BYTES })),
};
export const SessionPlanV2 = evolve(SessionPlan, (plan) =>
	plan.args("write", obj({ markdown: str({ max: MAX_PLAN_BYTES }), ...guard })).args(
		"submit",
		obj({
			conversation: ConversationKey,
			markdown: opt(str({ max: MAX_PLAN_BYTES })),
			...guard,
			requestId: str({ min: 1, max: 200 }),
		}),
	),
);

// A live request, not saved layout state. Reopening later cannot replay a close.
export const PlanPaneCloseEvent = obj({});

export const PlanPaneClose = planPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: PlanPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});

export function defaultSessionPlanSnapshot(session: string): SessionPlanSnapshot {
	return {
		session,
		adopted: false,
		markdown: DEFAULT_PLAN,
		updatedAt: null,
		revision: 0,
	};
}
