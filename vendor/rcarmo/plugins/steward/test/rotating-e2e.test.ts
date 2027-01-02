import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	ThingsList,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	owner,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardModels, StewardProxy } from "../contract.ts";
import { Fixture, KEY } from "./fixtures/rotatingprovider/contract.ts";

test("rotating auth is filtered from caller text, tool arguments, deltas and errors", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-custom-e2e-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	let harness: Awaited<ReturnType<typeof testHarness>> | undefined;
	t.after(async () => {
		await harness?.close(context);
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => {
		throw new Error("external network disabled");
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/rotatingprovider");
	server = await testServer({ plugins: [staged, fixture, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(server, context),
		client = await server.client(by, context);
	const provider = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const home = await things.pi({}, ctx);
		return (
			await makeThing(
				things,
				Fixture,
				{
					workspace: home,
					name: "Synthetic custom provider",
					input: {},
					by: { kind: "person", person: by.person },
				},
				ctx,
			)
		).thing;
	}, context);
	harness = await testHarness(
		server,
		{
			plugins: [staged, fixture, builtInPlugin("prompt"), builtInPlugin("providers"), builtInPlugin("mentions")],
			settings: "agent thing",
		},
		context,
	);
	const workspace = harness.workspace;
	let stewardId: string | undefined;
	await client.root(async (ctx) => {
		const at = await ctx.get(Workspace, { workspace });
		const made = await at.makeThing!({ kind: StewardModels.name, name: "Synthetic steward", input: {} }, ctx);
		const steward = idOf(ModelProvider, {
			thing: made.thing,
			kind: StewardModels.name,
			implements: ModelProvider.name,
		});
		assert.ok(steward);
		stewardId = steward;
		const ref = await ctx.get(StewardModels.contract, { workspace, thing: steward });
		await ref.setUpstream!({ upstream: provider }, ctx);
		await ref.setWhitelist!({ whitelist: [{ model: "custom-model" as never }] }, ctx);
		const agents = await ctx.get(ThingsList, { workspace, kind: AgentKind.name, from: "" });
		const { rows } = await until(agents.list, (v) => v.rows.length === 1, within("fixture agent", ctx));
		const agent = await ctx.get(AgentKind.contract, { workspace, thing: idOf(AgentKind, rows[0]!)! });
		const main = await until(agent.main!, (value) => value !== null, within("main conversation", ctx));
		assert.ok(main);
		const model = { provider: steward, model: "custom-model" as never, thinking: "off" } as const;
		await agent.setModel!({ model }, ctx);
		await agent.setModel!({ conversation: main, model }, ctx);
	}, context);
	assert.ok(stewardId);
	await harness.host.root(
		async (ctx) => {
			const proxy = await ctx.get(StewardProxy, { meta: stewardId as never });
			for (let i = 0; i < 2; i++) {
				const { requestId } = await proxy.start(
					{
						model: "custom-model" as never,
						context: { messages: [{ role: "user", content: "SYNTHETIC_TOOL_SECRET", timestamp: 1 }] },
					},
					ctx,
				);
				const events: unknown[] = [];
				for (let cursor = 0; ; ) {
					const page = await proxy.events({ requestId, cursor }, ctx);
					events.push(...page.events);
					if (page.done) break;
					cursor = page.nextCursor;
				}
				const text = JSON.stringify(events);
				assert.ok(text.includes("safe text"), text);
				assert.ok(text.includes("redacted"), text);
				assert.ok(text.includes('"type":"error"'), text);
				for (const secret of [
					KEY,
					"SYNTHETIC_HEADER_",
					"SYNTHETIC_ENV_",
					"SYNTHETIC_ENDPOINT_",
					"SYNTHETIC_OVERRIDE_",
				])
					assert.ok(!text.includes(secret), text);
				assert.ok(!text.includes("toolcall_delta"), text);
			}
		},
		withAbortSignal(AbortSignal.timeout(60000), context),
	);
});
