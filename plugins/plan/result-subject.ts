import { arr, checkValue, int, obj, type Static, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { isPermutation, MAX_PLAN_ITEMS, type StructuredSessionPlan } from "./markdown.ts";

export const OrderIndices = arr(int({ min: 1, max: MAX_PLAN_ITEMS }), { min: 2, max: 6 });
export const ProposalSchema = obj({
	revision: int({ min: 1 }),
	conversation: ConversationKey,
	order: OrderIndices,
	basis: str({ min: 64, max: 64, pattern: "^[a-f0-9]{64}$" }),
});
export type Proposal = Static<typeof ProposalSchema>;

/** Only a successful tool outcome may supply these fields. Never recover them from transcript arguments. */
export function proposalSubject(value: unknown): Proposal | undefined {
	if (
		!value ||
		typeof value !== "object" ||
		Object.keys(value).length !== 4 ||
		checkValue(ProposalSchema, value) !== undefined
	)
		return;
	const proposal = value as Proposal;
	if (!isPlanResultRevision(proposal.revision) || !isPermutation(proposal.order)) return;
	return proposal;
}

/** Revision numbers may be reused after replacement. Bind the operation to the exact source and origin. */
export async function proposalBasis(
	plan: StructuredSessionPlan,
	conversation: ConversationKey,
	order: readonly number[],
) {
	const source = JSON.stringify([plan.session, conversation, plan.revision, plan.markdown, order]);
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const PLAN_NAMESPACE = "rcarmo__plan";
export const PLAN_RESULT_TOOLS = ["plan", "patch", "update", "edit", "write", "reset"].map(
	(action) => `${PLAN_NAMESPACE}__${action}`,
);

export function isPlanResultRevision(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A settled call points to the authorised live revision. It never keeps checklist text in its subject. */
export function planResultRevision(subject: unknown): number | undefined {
	if (!subject || typeof subject !== "object" || Array.isArray(subject)) return undefined;
	const keys = Object.keys(subject);
	return keys.length === 1 && keys[0] === "revision" && "revision" in subject && isPlanResultRevision(subject.revision)
		? subject.revision
		: undefined;
}
