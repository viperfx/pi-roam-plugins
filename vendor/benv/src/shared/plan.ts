// A thread's steps as data: how a change lands on them, and how each stands on its card. No server or page code.

import type { Plan } from "../../contract.ts";
import type { Group } from "./threads.ts";

/** `before` with new `steps`, more of them `done`, or both; none where there are no steps to be done with. */
export function planned(
	before: Plan | undefined,
	steps: Plan["steps"] | undefined,
	done: number | undefined,
): Plan | undefined {
	const all = steps ?? before?.steps;
	if (all === undefined) return undefined;
	return { steps: all, done: Math.min(done ?? 0, all.length) };
}

/** How a step stands: over, the one the thread is at, or still to come. */
export type StepStand = "done" | "now" | "next";

/** `plan`'s steps, each with how it stands. */
export function standing({ steps, done }: Plan): readonly { readonly step: string; readonly stand: StepStand }[] {
	return steps.map((step, at) => ({ step, stand: at < done ? "done" : at === done ? "now" : "next" }));
}

/**
 * Whether a card says the thread's line too: where its steps don't tell what goes on, as it has none, all are done, or
 * it rests.
 */
export function saysLine(plan: Plan | undefined, group: Group): boolean {
	return plan === undefined || group !== "working" || plan.done >= plan.steps.length;
}
