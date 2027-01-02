import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { BACKGROUND_CONTEXT as context, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { owner, TEST_MODEL_PROVIDER, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { openNativeBroker } from "../broker.server.ts";

test("native broker sends synthetic Codex input, system and tools to a loopback endpoint", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-compatible-proof-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	let hits = 0,
		authorized = false,
		path = "";
	const key = `synthetic.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "SYNTHETIC_ACCOUNT" } })).toString("base64url")}.signature`;
	let body = "";
	let responses = 0;
	const stub = createServer((req, res) => {
		hits++;
		path = req.url ?? "";
		authorized =
			req.headers.authorization === `Bearer ${key}` && req.headers["chatgpt-account-id"] === "SYNTHETIC_ACCOUNT";
		if (req.url !== "/codex/responses" || req.method !== "POST") {
			res.writeHead(418);
			res.end();
			return;
		}
		responses++;
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const payload = Buffer.concat(chunks);
			body = (req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(payload) : payload).toString("utf8");
			res.writeHead(200, { "content-type": "text/event-stream" });
			const events = [
				{ type: "response.created", response: { id: "fixture", status: "in_progress", output: [] } },
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { id: "fixture-item", type: "message", role: "assistant", status: "in_progress", content: [] },
				},
				{
					type: "response.content_part.added",
					item_id: "fixture-item",
					output_index: 0,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				},
				{
					type: "response.output_text.delta",
					item_id: "fixture-item",
					output_index: 0,
					content_index: 0,
					delta: "codex fixture reply",
				},
				{
					type: "response.output_text.done",
					item_id: "fixture-item",
					output_index: 0,
					content_index: 0,
					text: "codex fixture reply",
				},
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						id: "fixture-item",
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "codex fixture reply", annotations: [] }],
					},
				},
				{
					type: "response.completed",
					response: {
						id: "fixture",
						status: "completed",
						output: [],
						usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
					},
				},
			];
			res.end(events.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""));
		});
	});
	await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		await server?.close(context);
		await new Promise<void>((resolve) => stub.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	});
	const address = stub.address();
	assert.ok(address && typeof address !== "string");
	const dataDir = join(dir, "data");
	await import("node:fs/promises").then((fs) => fs.mkdir(dataDir, { recursive: true }));
	await writeFile(
		join(dataDir, "models.json"),
		JSON.stringify({
			providers: {
				"openai-codex": {
					baseUrl: `http://127.0.0.1:${address.port}`,
					api: "openai-codex-responses",
					apiKey: key,
					models: [
						{
							id: "codex-fixture",
							name: "Synthetic Codex",
							api: "openai-codex-responses",
							maxTokens: 1024,
							contextWindow: 8192,
						},
					],
				},
			},
		}),
		{ mode: 0o600 },
	);
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	server = await testServer({ dataDir, plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(server, context);
	await server.host.root(
		async (ctx) => {
			const things = await ctx.get(Things, {});
			const home = await things.pi({}, ctx);
			const models = await ctx.get(SessionModels, { workspace: home, agents: "new" });
			await until(models.providers, (ids) => ids.length > 0, within("configured providers", ctx));
			const rows = await models.list!({}, ctx);
			const row = rows.find((row) => row.models.some((model) => model.model === "codex-fixture"));
			assert.ok(row);
			const secrets: string[] = [];
			const endpoints: string[] = [];
			const broker = await openNativeBroker(
				{
					home,
					person: by.person,
					provider: row.provider,
					model: "codex-fixture" as never,
					context: {
						messages: [
							{
								role: "system",
								content: "SYNTHETIC_SYSTEM",
								toolsAdded: [
									{
										name: "synthetic_tool",
										description: "synthetic",
										parameters: { type: "object", properties: {} },
									},
								],
								timestamp: 1,
							},
							{ role: "user", content: "SYNTHETIC_INPUT", timestamp: 2 },
						],
					},
				},
				ctx,
				{
					host: server!.host,
					verify: async () => {},
					onSecrets: (values) => secrets.push(...values),
					onEndpoint: (value) => endpoints.push(value),
				},
			);
			const events = [];
			for await (const event of broker.events) {
				if (JSON.stringify(event).includes(key))
					assert.ok(secrets.includes(key), "key observed before echoed event");
				events.push(event);
			}
			assert.ok(
				JSON.stringify(events).includes("codex fixture reply"),
				JSON.stringify({ events, hits, authorized, path }),
			);
			assert.ok(secrets.includes(key));
			assert.ok(endpoints.some((value) => value.includes("/codex/responses")));
			await broker.close();
		},
		withAbortSignal(AbortSignal.timeout(60000), context),
	);
	assert.ok(hits >= 1);
	assert.equal(responses, 1);
	assert.equal(authorized, true);
	assert.ok(body.includes("SYNTHETIC_INPUT"), body);
	assert.ok(body.includes("SYNTHETIC_SYSTEM"));
	assert.ok(body.includes("synthetic_tool"));
});
