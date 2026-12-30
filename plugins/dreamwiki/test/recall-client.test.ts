// The recall HTTP client: request shape against a mocked fetch, response projection, and that it throws on non-2xx /
// transport / timeout (so the inject hook fails open). No real server is touched.

import assert from "node:assert/strict";
import { it } from "node:test";
import { searchKnowledgeBank, searchUrl } from "../src/recall-client.ts";

function okResponse(json: unknown): Response {
	return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
}

it("builds the knowledge-bank search URL (trailing slashes trimmed, bank encoded)", () => {
	assert.equal(
		searchUrl("http://127.0.0.1:8888/", "wiki-kb"),
		"http://127.0.0.1:8888/v1/default/knowledge-banks/wiki-kb/search",
	);
});

it("POSTs {query,budget,max_tokens} with a Bearer header and projects the results", async () => {
	let seen: { url: string; init: RequestInit } | undefined;
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
		seen = { url: String(url), init: init ?? {} };
		return okResponse({
			results: [
				{
					text: "## Consolidation (03:29 UTC)",
					document_id: "journal-2026-12-30.md",
					filename: "journal-2026-12-30.md",
					tags: ["type:Journal", "folder:root"],
					document_url: "/v1/default/knowledge-banks/wiki-kb/documents/journal-2026-12-30.md/file",
					index: 6,
				},
			],
		});
	}) as unknown as typeof fetch;

	const results = await searchKnowledgeBank({
		serverUrl: "http://127.0.0.1:8888",
		bank: "wiki-kb",
		query: "dream wiki journal",
		budget: "mid",
		maxTokens: 1500,
		apiKey: "tenant-secret",
		timeoutMs: 800,
		fetchImpl,
	});

	assert.ok(seen);
	assert.equal(seen.url, "http://127.0.0.1:8888/v1/default/knowledge-banks/wiki-kb/search");
	assert.equal(seen.init.method, "POST");
	const headers = seen.init.headers as Record<string, string>;
	assert.equal(headers.authorization, "Bearer tenant-secret");
	assert.equal(headers["content-type"], "application/json");
	assert.deepEqual(JSON.parse(String(seen.init.body)), {
		query: "dream wiki journal",
		budget: "mid",
		max_tokens: 1500,
	});

	assert.equal(results.length, 1);
	assert.deepEqual(results[0], {
		text: "## Consolidation (03:29 UTC)",
		documentId: "journal-2026-12-30.md",
		filename: "journal-2026-12-30.md",
		tags: ["type:Journal", "folder:root"],
		documentUrl: "/v1/default/knowledge-banks/wiki-kb/documents/journal-2026-12-30.md/file",
	});
});

it("returns [] when the body has no results array, and drops entries without text", async () => {
	const fetchImpl = (async () =>
		okResponse({
			results: [{ document_id: "x.md" }, { text: "kept", document_id: "y.md" }],
		})) as unknown as typeof fetch;
	const results = await searchKnowledgeBank({
		serverUrl: "http://h",
		bank: "b",
		query: "q",
		budget: "low",
		maxTokens: 500,
		apiKey: "k",
		timeoutMs: 500,
		fetchImpl,
	});
	assert.equal(results.length, 1);
	assert.equal(results[0]?.text, "kept");
});

it("throws on a non-2xx response", async () => {
	const fetchImpl = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch;
	await assert.rejects(
		searchKnowledgeBank({
			serverUrl: "http://h",
			bank: "b",
			query: "q",
			budget: "mid",
			maxTokens: 500,
			apiKey: "k",
			timeoutMs: 500,
			fetchImpl,
		}),
		/403/,
	);
});

it("throws when the request exceeds the timeout (aborts)", async () => {
	const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
		const signal = init?.signal;
		return await new Promise<Response>((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(new Error("aborted")));
		});
	}) as unknown as typeof fetch;
	await assert.rejects(
		searchKnowledgeBank({
			serverUrl: "http://h",
			bank: "b",
			query: "q",
			budget: "mid",
			maxTokens: 500,
			apiKey: "k",
			timeoutMs: 10,
			fetchImpl,
		}),
	);
});
