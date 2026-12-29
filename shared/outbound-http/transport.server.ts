import http from "node:http";
import https from "node:https";
import type { DraftAddressPin } from "./draft.server.ts";

export interface OutboundHttpRequest {
	readonly method: string;
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body?: string;
	readonly allowInsecureTls: boolean;
	readonly timeoutMs: number;
	readonly signal?: AbortSignal;
	readonly draftPin?: DraftAddressPin;
}

const TRANSIENT_NETWORK_CODES = new Set([
	"EAI_AGAIN",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EPIPE",
	"ERR_SOCKET_CONNECTION_TIMEOUT",
	"ETIMEDOUT",
]);

/** Retry only recognised temporary resolver and socket failures. */
export function isTransientNetworkError(error: unknown): boolean {
	const hasTransientCode = (cause: unknown) =>
		cause instanceof Error && TRANSIENT_NETWORK_CODES.has((cause as NodeJS.ErrnoException).code ?? "");
	// Node may report one error per address when trying more than one address family.
	return error instanceof AggregateError
		? error.errors.length > 0 && error.errors.every(hasTransientCode)
		: hasTransientCode(error);
}

/** Keeps the original URL for HTTP Host and TLS checks. Node makes one request and follows no redirects. */
export async function sendNodeHttp(
	req: OutboundHttpRequest,
	limits: {
		readonly accepts: (status: number) => boolean;
		readonly maxBytes: number;
		readonly tooLarge: () => Error;
		readonly timedOut: () => Error;
	},
): Promise<{ status: number; bytes: Buffer }> {
	req.signal?.throwIfAborted();
	const url = new URL(req.url);
	if (req.draftPin && url.origin !== req.draftPin.origin) throw new Error("Draft probe origin changed.");
	const isHttps = url.protocol === "https:";
	const request = isHttps ? https.request : http.request;
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (error: unknown, result?: { status: number; bytes: Buffer }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			req.signal?.removeEventListener("abort", onAbort);
			if (result) resolve(result);
			else reject(error);
		};
		const client = request(
			url,
			{
				method: req.method,
				headers: {
					...req.headers,
					...(req.body !== undefined ? { "Content-Length": String(Buffer.byteLength(req.body, "utf8")) } : {}),
				},
				...(isHttps ? { rejectUnauthorized: !req.allowInsecureTls } : {}),
				...(req.draftPin ? { agent: false, lookup: req.draftPin.lookup } : {}),
			},
			(res) => {
				res.on("error", (error) => finish(error));
				if (settled) {
					client.destroy();
					return;
				}
				const status = res.statusCode ?? 0;
				if (!limits.accepts(status)) {
					finish(null, { status, bytes: Buffer.alloc(0) });
					client.destroy();
					return;
				}
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > limits.maxBytes) {
						finish(limits.tooLarge());
						client.destroy();
					} else chunks.push(chunk);
				});
				res.on("end", () => finish(null, { status, bytes: Buffer.concat(chunks) }));
			},
		);
		const timer = setTimeout(() => {
			finish(limits.timedOut());
			client.destroy();
		}, req.timeoutMs);
		timer.unref();
		const onAbort = () => {
			finish(req.signal?.reason);
			client.destroy();
		};
		client.on("error", (error) => finish(error));
		req.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			client.end(req.body);
		} catch (error) {
			finish(error);
			client.destroy();
		}
	});
}
