import { setTimeout as delay } from "node:timers/promises";
import { outboundLifetime, untilAborted } from "./lifetime.server.ts";

interface BatchItem<Method extends string> {
	readonly label: string | null;
	readonly method: Method;
	readonly path: string;
}

interface BatchAttempt {
	readonly signal: AbortSignal;
	readonly check: () => void;
	/** Call after preparation and the authority check, immediately before sending. */
	readonly onDispatch: () => void;
}

interface BatchError {
	readonly message: string;
	readonly status?: number;
	readonly retriable: boolean;
}

interface BatchLimits {
	readonly deadlineMs: number;
	readonly aggregateBytes: number;
	readonly maxWaitMs: number;
}

export async function runOutboundBatch<
	Method extends string,
	Item extends BatchItem<Method>,
	Response extends { readonly body: unknown },
>(
	items: readonly Item[],
	args: {
		readonly service: string;
		readonly signal?: AbortSignal;
		readonly limits: BatchLimits;
		readonly pauseMs: number;
		readonly throttleMs: number;
		readonly retries: number;
		readonly retryDelayMs: number;
		readonly backoffFactor: number;
		readonly failFast: boolean;
		readonly dispatch: (item: Item, attempt: BatchAttempt) => Promise<Response>;
		readonly describeError: (error: unknown) => BatchError | undefined;
		readonly now?: () => number;
	},
) {
	const { service, signal, limits } = args;
	const deadlineMessage = `${service} batch overall deadline exceeded.`;
	const lifetime = outboundLifetime(signal, { ms: limits.deadlineMs, message: deadlineMessage, now: args.now });
	const wait = async (ms: number) => {
		lifetime.check();
		if (ms > 0) await delay(Math.min(ms, lifetime.remainingMs()), undefined, { signal: lifetime.signal });
		lifetime.check();
	};
	const results: (BatchItem<Method> & {
		index: number;
		ok: boolean;
		attemptCount: number;
		durationMs: number;
		response?: Response;
		error?: BatchError;
	})[] = [];
	let stoppedEarly = false;
	let aggregateBytes = 0;
	let lastDispatchAt: number | undefined;
	try {
		for (const [index, item] of items.entries()) {
			let attemptCount = 0;
			let itemDispatchAt = 0;
			const details = () => ({
				index,
				label: item.label,
				method: item.method,
				path: item.path,
				attemptCount,
				durationMs: Math.max(0, Math.trunc(lifetime.now() - itemDispatchAt)),
			});
			try {
				await wait(index > 0 ? args.pauseMs : 0);
				let retryWait = 0;
				while (true) {
					const throttle = lastDispatchAt === undefined ? 0 : args.throttleMs - (lifetime.now() - lastDispatchAt);
					await wait(Math.max(retryWait, throttle));
					let response: Response;
					let bytes: number;
					const priorAttempts = attemptCount;
					try {
						response = await untilAborted(lifetime.signal, () =>
							args.dispatch(item, {
								signal: lifetime.signal,
								check: lifetime.check,
								onDispatch: () => {
									lifetime.check();
									itemDispatchAt = lastDispatchAt = lifetime.now();
									attemptCount += 1;
								},
							}),
						);
						lifetime.check();
						// The caller projects the response before either accounting for or retaining it.
						bytes = Buffer.byteLength(JSON.stringify(response.body ?? null), "utf8");
						lifetime.check();
					} catch (error) {
						lifetime.check(); // parent cancellation or the batch deadline takes priority
						// An authority refusal is not an outcome of an earlier dispatch.
						if (attemptCount === priorAttempts) throw error;
						const info = args.describeError(error);
						const retriable = item.method === "GET" && info?.retriable === true;
						if (retriable && attemptCount <= args.retries) {
							retryWait = Math.min(
								limits.maxWaitMs,
								Math.trunc(args.retryDelayMs * args.backoffFactor ** (attemptCount - 1)),
							);
							continue;
						}
						results.push({
							...details(),
							ok: false,
							error: {
								message: info?.message ?? `${service} API request failed.`,
								...(info?.status !== undefined ? { status: info.status } : {}),
								retriable,
							},
						});
						stoppedEarly = args.failFast;
						break;
					}
					if (aggregateBytes + bytes > limits.aggregateBytes) {
						results.push({
							...details(),
							ok: false,
							error: {
								message: `${service} batch aggregate response cap (${limits.aggregateBytes} bytes) exceeded; response discarded.`,
								retriable: false,
							},
						});
						stoppedEarly = true;
						break;
					}
					aggregateBytes += bytes;
					results.push({ ...details(), ok: true, response });
					break;
				}
			} catch (error) {
				signal?.throwIfAborted();
				if (!lifetime.deadlineExceeded()) throw error;
				if (attemptCount > 0) {
					results.push({ ...details(), ok: false, error: { message: deadlineMessage, retriable: false } });
				}
				stoppedEarly = true;
			}
			if (stoppedEarly) break;
		}
	} finally {
		lifetime.close();
	}
	const successCount = results.filter((result) => result.ok).length;
	const failureCount = results.length - successCount;
	return {
		mode: "batch" as const,
		ok: failureCount === 0 && !stoppedEarly,
		requestCount: items.length,
		attemptedCount: results.length,
		skippedCount: items.length - results.length,
		successCount,
		failureCount,
		stoppedEarly,
		results,
	};
}
