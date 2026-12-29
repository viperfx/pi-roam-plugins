import { invalid, type ThingId } from "@earendil-works/pi-roam/v1";

/** One owner per Thing, across all callers and holds, including settings writes. */
export class RepositoryGate {
	readonly #held = new Set<ThingId>();

	busy(thing: ThingId): boolean {
		return this.#held.has(thing);
	}

	async run<T>(thing: ThingId, act: () => Promise<T>): Promise<T> {
		if (this.#held.has(thing)) throw invalid("args", "restic: a run or settings update is already in progress");
		this.#held.add(thing);
		try {
			return await act();
		} finally {
			this.#held.delete(thing);
		}
	}
}
