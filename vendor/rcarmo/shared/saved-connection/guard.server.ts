// The server facet owns one queue per Thing. Once an operation is registered,
// hold the queue for approval and transport start, not for the remote reply.
export type SavedConnectionDispatch = <T>(
	start: () => Promise<T>,
	/** A bounded live approval performed inside this queue turn, directly before start. */
	beforeStart?: () => Promise<void>,
) => Promise<T>;

export type SavedConnectionGuard<State> = {
	readonly signal: AbortSignal;
	readonly dispatch: SavedConnectionDispatch;
	readonly assertCurrent: () => Promise<void>;
	readonly assertRecordCurrent: (current: State | undefined) => void;
};

export function createSavedConnectionGate<Id, State>(
	unchanged: (snapshot: State, current: State) => boolean,
	changedError: () => Error,
) {
	const edits = new Map<Id, Promise<void>>();
	const active = new Map<Id, Set<AbortController>>();
	let closed = false;

	const edit = async <T>(id: Id, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> => {
		const previous = edits.get(id) ?? Promise.resolve();
		const current = previous.then(() => {
			signal?.throwIfAborted();
			if (closed) throw changedError();
			return fn();
		});
		const settled = current.then(
			() => undefined,
			() => undefined,
		);
		edits.set(id, settled);
		try {
			return await current;
		} finally {
			if (edits.get(id) === settled) edits.delete(id);
		}
	};

	const invalidate = (id: Id) => {
		for (const controller of active.get(id) ?? []) controller.abort(changedError());
	};

	const run = async <T>(
		id: Id,
		parent: AbortSignal | undefined,
		snapshot: () => Promise<State>,
		readCurrent: () => Promise<State | undefined>,
		perform: (stored: State, guard: SavedConnectionGuard<State>) => Promise<T>,
		publish?: (result: T, stored: State, guard: SavedConnectionGuard<State>) => void | Promise<void>,
	): Promise<T> => {
		const controller = new AbortController();
		const onParentAbort = () => controller.abort(parent?.reason);
		let registered: Set<AbortController> | undefined;
		try {
			const stored = await edit(id, parent, async () => {
				const state = await snapshot();
				parent?.throwIfAborted();
				if (closed) throw changedError();
				parent?.addEventListener("abort", onParentAbort, { once: true });
				registered = active.get(id) ?? new Set<AbortController>();
				registered.add(controller);
				active.set(id, registered);
				return state;
			});
			const assertRecordCurrent = (current: State | undefined) => {
				controller.signal.throwIfAborted();
				if (current === undefined || !unchanged(stored, current)) throw changedError();
			};
			const assertCurrent = async () => {
				controller.signal.throwIfAborted();
				assertRecordCurrent(await readCurrent());
			};
			const guard: SavedConnectionGuard<State> = {
				signal: controller.signal,
				assertRecordCurrent,
				assertCurrent,
				dispatch: async (start, beforeStart) => {
					const { reply } = await edit(id, controller.signal, async () => {
						assertRecordCurrent(await readCurrent());
						if (beforeStart) {
							await beforeStart();
							controller.signal.throwIfAborted();
						}
						// Box the promise so the queue releases as soon as transport has started.
						return { reply: start() };
					});
					return reply;
				},
			};
			let result: T;
			try {
				controller.signal.throwIfAborted();
				result = await perform(stored, guard);
			} catch (error) {
				// Do not return old-connection errors either.
				await edit(id, controller.signal, assertCurrent);
				throw error;
			}
			return await edit(id, controller.signal, async () => {
				await assertCurrent();
				await publish?.(result, stored, guard);
				controller.signal.throwIfAborted();
				return result;
			});
		} finally {
			controller.abort();
			registered?.delete(controller);
			if (registered?.size === 0) active.delete(id);
			parent?.removeEventListener("abort", onParentAbort);
		}
	};

	return {
		edit,
		invalidate,
		run,
		close() {
			closed = true;
			for (const id of active.keys()) invalidate(id);
		},
	};
}
