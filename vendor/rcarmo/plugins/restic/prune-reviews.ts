import { randomUUID } from "node:crypto";
import { invalid } from "@earendil-works/pi-roam/v1";
import { MAX_PRUNE_IDS } from "./contract.ts";

const LIFETIME_MS = 5 * 60_000;
const MAX_REVIEWS = 128;

export interface PruneScope {
	readonly person: string;
	readonly workspace: string;
	readonly thing: string;
	readonly machine: string;
	readonly repository: string;
	readonly configRevision: number;
}

const keyOf = ({ person, workspace, thing }: PruneScope) => JSON.stringify([person, workspace, thing]);

export class PruneReviews {
	readonly #reviews = new Map<
		string,
		{
			readonly scope: PruneScope;
			readonly previewId: string;
			readonly expiresAt: number;
			readonly snapshotIds: readonly string[];
		}
	>();

	issue(scope: PruneScope, rawIds: readonly string[], now = Date.now()) {
		if (rawIds.length > MAX_PRUNE_IDS || rawIds.some((id) => !/^[0-9a-f]{64}$/.test(id)))
			throw invalid("args", "restic: the pruning plan cannot be reviewed safely");
		for (const [key, plan] of this.#reviews) if (plan.expiresAt <= now) this.#reviews.delete(key);
		const key = keyOf(scope);
		this.#reviews.delete(key);
		const snapshotIds = [...new Set(rawIds)].sort();
		const expiresAt = now + LIFETIME_MS;
		if (!snapshotIds.length) return { previewId: null, expiresAt, snapshotIds };
		if (this.#reviews.size >= MAX_REVIEWS)
			throw invalid("args", "restic: too many pending pruning reviews; wait for one to expire");
		const previewId = randomUUID();
		this.#reviews.set(key, { scope: { ...scope }, previewId, expiresAt, snapshotIds });
		return { previewId, expiresAt, snapshotIds: [...snapshotIds] };
	}

	consume(scope: PruneScope, previewId: string, now = Date.now()): readonly string[] {
		const key = keyOf(scope);
		const plan = this.#reviews.get(key);
		if (plan?.expiresAt !== undefined && plan.expiresAt <= now) this.#reviews.delete(key);
		if (
			!plan ||
			plan.previewId !== previewId ||
			plan.expiresAt <= now ||
			plan.scope.configRevision !== scope.configRevision ||
			plan.scope.machine !== scope.machine ||
			plan.scope.repository !== scope.repository
		)
			throw invalid("args", "restic: pruning review expired or the repository changed; review again");
		this.#reviews.delete(key);
		return [...plan.snapshotIds];
	}

	clear(thing: string) {
		for (const [key, plan] of this.#reviews) if (plan.scope.thing === thing) this.#reviews.delete(key);
	}
}
