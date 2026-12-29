import { createHash } from "node:crypto";
import type { ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { Claim } from "./schedule.server.ts";

export type FiringOutcome = "blocked" | "interrupted" | "failed" | "succeeded" | "busy";

export const scheduleLockName = (dataDir: string) =>
	`rcarmo-restic-schedule-${createHash("sha256").update(dataDir).digest("hex").slice(0, 24)}`;

/** A generation offers an in-process handoff before sending the RPC. The RPC isn't the work's lifetime. */
export class ScheduledDelivery {
	readonly #offers = new Map<
		string,
		{
			readonly claim: Claim;
			readonly completion: PromiseWithResolvers<FiringOutcome>;
			owned: boolean;
		}
	>();

	offer(claim: Claim): (otherwise: FiringOutcome) => Promise<FiringOutcome> {
		const entry = { claim, completion: Promise.withResolvers<FiringOutcome>(), owned: false };
		this.#offers.set(claim.token, entry);
		return async (otherwise) => {
			// Close the offer synchronously. A late RPC handler must not start after we release the lock.
			this.#offers.delete(claim.token);
			return entry.owned ? await entry.completion.promise : otherwise;
		};
	}

	take(token: string, thing: ThingId, workspace: WorkspaceId): ((outcome: FiringOutcome) => void) | undefined {
		const entry = this.#offers.get(token);
		if (!entry || entry.owned || entry.claim.thing !== thing || entry.claim.workspace !== workspace) return undefined;
		entry.owned = true;
		return entry.completion.resolve;
	}
}
