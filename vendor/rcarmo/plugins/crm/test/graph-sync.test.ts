import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
	classifyGraphMessage,
	type GraphMailMessage,
	readGraphSyncConfig,
	syncGraphMail,
	validateGraphSyncConfig,
} from "../graph-sync.ts";

const roots: string[] = [];
afterEach(() => {
	while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function temp(): string {
	const root = mkdtempSync(join(tmpdir(), "crm-graph-sync-"));
	roots.push(root);
	return root;
}

function message(id: string, subject: string, address: string) {
	return {
		id,
		"@odata.etag": `etag-${id}`,
		internetMessageId: `<${id}@example.com>`,
		conversationId: `thread-${id}`,
		sentDateTime: "2026-09-04T10:00:00Z",
		receivedDateTime: "2026-09-04T10:00:01Z",
		lastModifiedDateTime: "2026-09-04T10:00:02Z",
		subject,
		from: { emailAddress: { name: "Jamie", address: "owner@example.com" } },
		toRecipients: [{ emailAddress: { name: "Person", address } }],
		ccRecipients: [],
		hasAttachments: false,
	};
}

function config(root: string) {
	const path = join(root, "config.json");
	writeFileSync(
		path,
		JSON.stringify(
			{
				version: 1,
				since: "2026-09-01",
				outputDir: "./export",
				folders: ["sentitems", "inbox"],
				identities: ["owner@example.com"],
				maxMessages: 20,
				auth: { tokenEnv: "TEST_GRAPH_TOKEN" },
				rules: [
					{ name: "career", addresses: ["person@example.com"] },
					{ name: "customer", domains: ["customer.example"] },
					{ name: "topic", subjectIncludes: ["Project Alpha"] },
				],
			},
			null,
			2,
		),
	);
	return path;
}

function mockFetch(
	messages: GraphMailMessage[],
	mime = "From: Jamie <owner@example.com>\r\nTo: Person <person@example.com>\r\nSubject: Project Alpha\r\nMessage-ID: <1@example.com>\r\n\r\nHello",
) {
	return (async (input: string | URL | Request) => {
		const url = String(input);
		if (url.endsWith("/$value"))
			return new Response(mime, { status: 200, headers: { "content-type": "message/rfc822" } });
		return Response.json({ value: messages });
	}) as typeof fetch;
}

describe("Graph sync config", () => {
	test("resolves relative output paths and normalizes rules", () => {
		const root = temp();
		const parsed = readGraphSyncConfig(config(root));
		assert.equal(parsed.outputDir, join(root, "export"));
		assert.deepEqual(parsed.identities, ["owner@example.com"]);
		assert.deepEqual(parsed.rules[1].domains, ["customer.example"]);
	});

	test("requires bounded rules and an explicit auth source", () => {
		assert.throws(
			() => validateGraphSyncConfig({ version: 1, since: "2026-09-01", outputDir: ".", rules: [], auth: {} }),
			/rules/,
		);
	});
});

describe("Graph message selection", () => {
	test("matches addresses, domains and subjects without hard-coded customers", () => {
		const rules = validateGraphSyncConfig({
			version: 1,
			since: "2026-09-01",
			outputDir: ".",
			auth: { tokenEnv: "TOKEN" },
			rules: [
				{ name: "person", addresses: ["person@example.com"] },
				{ name: "domain", domains: ["customer.example"] },
				{ name: "subject", subjectIncludes: ["alpha"] },
			],
		}).rules;
		assert.deepEqual(classifyGraphMessage(message("1", "Project Alpha", "person@example.com"), rules), [
			"person",
			"subject",
		]);
		assert.deepEqual(classifyGraphMessage(message("2", "Other", "a@customer.example"), rules), ["domain"]);
	});
});

describe("Graph MIME export", () => {
	test("previews without writing or downloading MIME", async () => {
		const root = temp();
		let mimeCalls = 0;
		const fetchImpl = (async (input: string | URL | Request) => {
			if (String(input).endsWith("/$value")) mimeCalls++;
			return Response.json({ value: [message("1", "Project Alpha", "person@example.com")] });
		}) as typeof fetch;
		const result = await syncGraphMail(config(root), {
			apply: false,
			token: "token",
			fetch: fetchImpl,
			sleep: async () => {},
		});
		assert.equal(result.selected, 1);
		assert.equal(result.exported, 0);
		assert.equal(mimeCalls, 0);
		assert.equal(existsSync(result.manifestPath), false);
	});

	test("writes original MIME plus Graph references and is idempotent", async () => {
		const root = temp();
		const path = config(root);
		const fetchImpl = mockFetch([message("1", "Project Alpha", "person@example.com")]);
		const first = await syncGraphMail(path, { apply: true, token: "token", fetch: fetchImpl, sleep: async () => {} });
		assert.partialDeepStrictEqual(first, { selected: 1, exported: 1, skipped: 0, failed: 0 });
		const manifest = JSON.parse(readFileSync(first.manifestPath, "utf8"));
		assert.partialDeepStrictEqual(manifest.entries[0], {
			graphImmutableId: "1",
			internetMessageId: "<1@example.com>",
			conversationId: "thread-1",
			scopes: ["career", "topic"],
		});
		assert.equal(readFileSync(first.files[0], "utf8").includes("Message-ID: <1@example.com>"), true);

		const second = await syncGraphMail(path, {
			apply: true,
			token: "token",
			fetch: fetchImpl,
			sleep: async () => {},
		});
		assert.partialDeepStrictEqual(second, { selected: 1, exported: 0, skipped: 1, failed: 0 });

		writeFileSync(first.files[0], "damaged export");
		const repaired = await syncGraphMail(path, {
			apply: true,
			token: "token",
			fetch: fetchImpl,
			sleep: async () => {},
		});
		assert.partialDeepStrictEqual(repaired, { selected: 1, exported: 1, skipped: 0, failed: 0 });
		assert.match(readFileSync(repaired.files[0], "utf8"), /Message-ID: <1@example.com>/);
	});

	test("fails closed when selection exceeds the configured limit", async () => {
		const root = temp();
		const path = config(root);
		const raw = JSON.parse(readFileSync(path, "utf8"));
		raw.maxMessages = 1;
		writeFileSync(path, JSON.stringify(raw));
		await assert.rejects(
			syncGraphMail(path, {
				apply: false,
				token: "token",
				fetch: mockFetch([
					message("1", "Project Alpha", "person@example.com"),
					message("2", "Project Alpha", "person@example.com"),
				]),
				sleep: async () => {},
			}),
			/above maxMessages/,
		);
	});
});

test("refuses an off-origin paging URL before another request can carry the bearer token", async () => {
	const root = temp();
	const path = config(root);
	const calls: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		calls.push(String(input));
		assert.equal(init?.redirect, "error");
		return Response.json({ value: [], "@odata.nextLink": "https://example.net/mail" });
	};
	await assert.rejects(
		syncGraphMail(path, { token: "test-token", fetch: fetchImpl, sleep: async () => {} }),
		/unexpected mail URL/,
	);
	assert.equal(calls.length, 1);
	assert.equal(new URL(calls[0]).hostname, "graph.microsoft.com");
});

test("rejects inline bearer tokens and invalid calendar dates in config", () => {
	const base = {
		version: 1,
		since: "2026-09-01",
		outputDir: "export",
		rules: [{ name: "example", addresses: ["me@example.com"] }],
	};
	assert.throws(() => validateGraphSyncConfig({ ...base, auth: { token: "not-a-reference" } }), /must name/);
	assert.throws(
		() => validateGraphSyncConfig({ ...base, since: "2026-02-31", auth: { token: "$CRM_TEST_TOKEN" } }),
		/valid YYYY-MM-DD/,
	);
	assert.deepEqual(validateGraphSyncConfig({ ...base, auth: { token: "!/test/graph-token" } }).auth.tokenCommand, [
		"/test/graph-token",
	]);
});

test("keeps config excerpts, server paths and bearer values out of Graph errors", async () => {
	const root = temp();
	const path = config(root);
	const safe = (err: Error) => !err.message.includes(root) && !err.message.includes("fixture-secret");
	await assert.rejects(
		syncGraphMail(path, {
			token: "fixture-secret",
			fetch: async () => {
				throw new Error("fixture-secret");
			},
		}),
		safe,
	);
	writeFileSync(path, "fixture-secret");
	assert.throws(() => readGraphSyncConfig(path), safe);
});
