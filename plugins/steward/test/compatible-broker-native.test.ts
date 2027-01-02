import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { owner, TEST_MODEL_PROVIDER, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { openNativeBroker } from "../broker.server.ts";

test("native broker pairs the compatible model with its bound revision and synthetic credential", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-compatible-proof-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	let hits = 0,
		authorized = false;
	const key = "synthetic-compatible-broker-key-ae51";
	const stub = createServer((req, res) => {
		hits++;
		authorized = req.headers.authorization === `Bearer ${key}`;
		if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
			res.writeHead(418);
			res.end();
			return;
		}
		req.resume();
		res.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (delta: object, finish_reason: string | null) => ({
			id: "fixture",
			object: "chat.completion.chunk",
			created: 1,
			model: "compatible-fixture",
			choices: [{ index: 0, delta, finish_reason }],
		});
		res.end(
			`data: ${JSON.stringify(chunk({ role: "assistant", content: `compatible native broker works ${key}` }, null))}\n\ndata: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`,
		);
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
				"fixture-compatible": {
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					api: "openai-completions",
					apiKey: key,
					models: [{ id: "compatible-fixture", name: "Fixture chat", maxTokens: 1024, contextWindow: 8192 }],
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
			const row = rows.find((row) => row.models.some((model) => model.model === "compatible-fixture"));
			assert.ok(row);
			const secrets: string[] = [];
			const endpoints: string[] = [];
			const broker = await openNativeBroker(
				{
					home,
					person: by.person,
					provider: row.provider,
					model: "compatible-fixture" as never,
					context: { messages: [{ role: "user", content: "synthetic request", timestamp: 1 }] },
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
			assert.ok(JSON.stringify(events).includes("compatible native broker works"));
			assert.ok(secrets.includes(key));
			assert.ok(endpoints.some((value) => value.includes("/v1/chat/completions")));
			await broker.close();
		},
		withAbortSignal(AbortSignal.timeout(60000), context),
	);
	assert.equal(hits, 1);
	assert.equal(authorized, true);
});
