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
