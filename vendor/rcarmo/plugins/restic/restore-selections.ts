import { randomUUID } from "node:crypto";
import { invalid } from "@earendil-works/pi-roam/v1";
import type { PruneScope } from "./prune-reviews.ts";
import { validateRestoreSelection } from "./validate.ts";

const LIFETIME_MS = 5 * 60_000;
const MAX_REVIEWS = 128;
const keyOf = ({ person, workspace, thing }: PruneScope) => JSON.stringify([person, workspace, thing]);

/** Each person can review one targeted restore per Thing. The request to apply it carries no paths. */
export class RestoreSelections {
	readonly #reviews = new Map<
		string,
		{
			scope: PruneScope;
			snapshotId: string;
			selectionId: string;
			expiresAt: number;
			paths: readonly string[];
		}
	>();

	issue(scope: PruneScope, snapshotId: string, rawPaths: readonly string[], now = Date.now()) {
		const paths = validateRestoreSelection(rawPaths);
		for (const [key, plan] of this.#reviews) if (plan.expiresAt <= now) this.#reviews.delete(key);
		const key = keyOf(scope);
		this.#reviews.delete(key);
		if (this.#reviews.size >= MAX_REVIEWS)
			throw invalid("args", "restic: too many pending restore reviews; wait for one to expire");
		const selectionId = randomUUID();
		const expiresAt = now + LIFETIME_MS;
		this.#reviews.set(key, { scope: { ...scope }, snapshotId, selectionId, expiresAt, paths });
		return { selectionId, expiresAt, paths: [...paths] };
	}

	consume(scope: PruneScope, snapshotId: string, selectionId: string, now = Date.now()): readonly string[] {
		const key = keyOf(scope);
		const plan = this.#reviews.get(key);
		if (plan && plan.expiresAt <= now) this.#reviews.delete(key);
		if (
			!plan ||
			plan.snapshotId !== snapshotId ||
			plan.selectionId !== selectionId ||
			plan.expiresAt <= now ||
			plan.scope.configRevision !== scope.configRevision ||
			plan.scope.machine !== scope.machine ||
			plan.scope.repository !== scope.repository
		)
			throw invalid("args", "restic: the restore review expired or the snapshot or settings changed; review again");
		this.#reviews.delete(key);
		return [...plan.paths];
	}

	clear(thing: string) {
		for (const [key, plan] of this.#reviews) if (plan.scope.thing === thing) this.#reviews.delete(key);
	}
}
