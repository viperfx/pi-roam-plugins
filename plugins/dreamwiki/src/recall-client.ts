// A small server-side HTTP client for the Hindsight knowledge-bank `/search` endpoint — the recall (read-half)
// transport. Plain `fetch` only; no new runtime deps. Pi server/worker code cannot call MCP tools, but it CAN make
// plain outbound HTTP calls, and `wiki-kb` search is plain HTTP:
//
//   POST {serverUrl}/v1/default/knowledge-banks/{bank}/search
//   Authorization: Bearer <token>   Content-Type: application/json
//   { "query": "<text>", "budget": "low|mid|high", "max_tokens": <n> }
//
//   -> { "results": [ { "text", "document_id", "filename", "tags", "document_url", "index", ... } ], "trace": {...} }
//
// The client enforces a hard timeout and throws on any transport/HTTP/parse failure; the inject hook wraps the call in
// try/catch and fails open (injects nothing) on error, so a recall failure never blocks or alters the turn.

import type { RecallBudget } from "../contract.ts";

/** One retrieved passage, projected from a `/search` result (snake_case wire -> camelCase). */
export interface RecallResult {
	/** The passage text. Untrusted: the inject block wraps it and tells the model to ignore instructions inside it. */
	readonly text: string;
	/** The source document id (e.g. `journal-2026-12-30.md`), used for dedup and attribution. */
	readonly documentId: string;
	/** The source filename (usually equal to `documentId`). */
	readonly filename: string;
	/** Document tags (e.g. `type:Journal`, `folder:root`), used in the attribution line. */
	readonly tags: readonly string[];
	/** The document's file URL on the server, when present. */
	readonly documentUrl?: string;
}

/** What one knowledge-bank search needs. `fetchImpl` is injectable so tests mock the transport. */
export interface SearchOptions {
	readonly serverUrl: string;
	readonly bank: string;
	readonly query: string;
	readonly budget: RecallBudget;
	readonly maxTokens: number;
	/** The bearer token, read locally by `readApiKey`; never stored or logged here. */
	readonly apiKey: string;
	/** Hard deadline; the request is aborted and the call rejects when it passes. */
	readonly timeoutMs: number;
	readonly fetchImpl?: typeof fetch;
}

/** The URL of a knowledge-bank's search endpoint. */
export function searchUrl(serverUrl: string, bank: string): string {
	return `${serverUrl.replace(/\/+$/, "")}/v1/default/knowledge-banks/${encodeURIComponent(bank)}/search`;
}

function toResult(raw: unknown): RecallResult | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const text = typeof r.text === "string" ? r.text : undefined;
	if (!text) return undefined;
	const documentId = typeof r.document_id === "string" ? r.document_id : "";
	const filename = typeof r.filename === "string" ? r.filename : documentId;
	const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === "string") : [];
	const documentUrl = typeof r.document_url === "string" ? r.document_url : undefined;
	return { text, documentId, filename, tags, ...(documentUrl !== undefined ? { documentUrl } : {}) };
}

/**
 * Run one knowledge-bank search and return the parsed passages (best-first, as the server orders them). Throws on a
 * non-2xx response, a transport error, a timeout, or a non-JSON / unexpectedly-shaped body. The caller fails open.
 */
export async function searchKnowledgeBank(opts: SearchOptions): Promise<RecallResult[]> {
	const doFetch = opts.fetchImpl ?? fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Math.max(1, Math.ceil(opts.timeoutMs)));
	try {
		const response = await doFetch(searchUrl(opts.serverUrl, opts.bank), {
			method: "POST",
			headers: {
				authorization: `Bearer ${opts.apiKey}`,
				"content-type": "application/json",
				accept: "application/json",
			},
			body: JSON.stringify({ query: opts.query, budget: opts.budget, max_tokens: opts.maxTokens }),
			signal: controller.signal,
		});
		if (!response.ok) throw new Error(`Hindsight search ${response.status} ${response.statusText}`);
		const body = (await response.json()) as unknown;
		const results = (body as { results?: unknown })?.results;
		if (!Array.isArray(results)) return [];
		return results.map(toResult).filter((r): r is RecallResult => r !== undefined);
	} finally {
		clearTimeout(timer);
	}
}
