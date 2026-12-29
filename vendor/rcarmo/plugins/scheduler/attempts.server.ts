import type { ClaimedDueTask, SchedulerStore } from "./store.ts";

const MAX_SCHEDULED_ATTEMPTS = 4;

/** A process-local admission bound in addition to the persisted, cross-process claim lease. */
export class ScheduledAttempts {
	#active = new Map<string, Promise<void>>();

	dispatch(
		store: Pick<SchedulerStore, "claimDueTasks">,
		nowMs: number,
		run: (claim: ClaimedDueTask) => Promise<unknown>,
		onError: (id: string, error: unknown) => void,
	) {
		const due = store.claimDueTasks(nowMs, undefined, MAX_SCHEDULED_ATTEMPTS - this.#active.size, [
			...this.#active.keys(),
		]);
		for (const claim of due.claimed) {
			const id = claim.task.id;
			const attempt = Promise.resolve()
				.then(() => run(claim))
				.then(
					() => {},
					(error) => onError(id, error),
				)
				.finally(() => {
					this.#active.delete(id);
				});
			this.#active.set(id, attempt);
		}
		return due;
	}

	async settle() {
		await Promise.allSettled(this.#active.values());
	}
}
