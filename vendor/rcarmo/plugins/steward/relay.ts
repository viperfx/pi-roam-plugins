/** One worker request's server-scoped stream, with cancellation before and during polling. */
export async function relayStewardEvents(
	pipe: {
		start(): Promise<{ requestId: string }>;
		poll(
			requestId: string,
			cursor: number,
		): Promise<{ events: readonly unknown[]; nextCursor: number; done: boolean }>;
		cancel(requestId: string): Promise<unknown>;
		receive(event: unknown): boolean;
	},
	signal?: AbortSignal,
): Promise<void> {
	let requestId = "";
	let cancelling = false;
	const cancel = () => {
		if (!requestId || cancelling) return;
		cancelling = true;
		void pipe.cancel(requestId).catch(() => {});
	};
	const checkAborted = () => {
		if (signal?.aborted) {
			cancel();
			throw new Error("Steward: request aborted");
		}
	};
	try {
		checkAborted();
		({ requestId } = await pipe.start());
		signal?.addEventListener("abort", cancel, { once: true });
		// The signal may have fired before the start RPC supplied the request id.
		checkAborted();
		let cursor = 0;
		for (;;) {
			const page = await pipe.poll(requestId, cursor);
			checkAborted();
			for (const event of page.events) if (pipe.receive(event)) return;
			if (page.done) throw new Error("Steward: stream ended without a final result");
			cursor = page.nextCursor;
		}
	} catch (error) {
		cancel();
		throw error;
	} finally {
		signal?.removeEventListener("abort", cancel);
	}
}
