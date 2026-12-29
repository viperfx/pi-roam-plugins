/** Own cancellation for one probe or batch, including work before and after the socket. */
export function outboundLifetime(
	parent?: AbortSignal,
	budget?: {
		readonly ms: number;
		readonly message: string;
		readonly now?: () => number;
	},
) {
	const controller = new AbortController();
	const now = budget?.now ?? (() => performance.now());
	const deadline = budget ? now() + budget.ms : Infinity;
	const deadlineError = budget ? new Error(budget.message) : undefined;
	const expire = () => controller.abort(deadlineError);
	const onParentAbort = () => controller.abort(parent?.reason);
	if (parent?.aborted) onParentAbort();
	else parent?.addEventListener("abort", onParentAbort, { once: true });
	const timer = budget ? setTimeout(expire, budget.ms) : undefined;
	timer?.unref();
	const deadlineExceeded = () => {
		if (now() >= deadline) expire();
		return deadlineError !== undefined && controller.signal.reason === deadlineError;
	};
	return {
		signal: controller.signal,
		now,
		deadlineExceeded,
		remainingMs: () => Math.max(0, deadline - now()),
		check: () => {
			parent?.throwIfAborted();
			deadlineExceeded();
			controller.signal.throwIfAborted();
		},
		close: () => {
			clearTimeout(timer);
			parent?.removeEventListener("abort", onParentAbort);
			controller.abort();
		},
	};
}

/** Stop awaiting a resolver or stand-in even if it cannot cancel its underlying work. */
export async function untilAborted<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
	if (!signal) return run();
	signal.throwIfAborted();
	let onAbort: (() => void) | undefined;
	try {
		return await new Promise<T>((resolve, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			run().then(resolve, reject);
		});
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}
