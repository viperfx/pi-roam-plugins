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
import { StewardModels } from "../contract.ts";
import { Fixture, KEY } from "./fixtures/customprovider/contract.ts";

test("full Steward request uses custom native provider without credential reaching caller", async (t) => {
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
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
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
	await client.root(async (ctx) => {
		const at = await ctx.get(Workspace, { workspace });
		const made = await at.makeThing!({ kind: StewardModels.name, name: "Synthetic steward", input: {} }, ctx);
		const steward = idOf(ModelProvider, {
			thing: made.thing,
			kind: StewardModels.name,
			implements: ModelProvider.name,
		});
		assert.ok(steward);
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
	const result = await harness.ask("SYNTHETIC_ECHO_SECRET", withAbortSignal(AbortSignal.timeout(60000), context));
	assert.equal(result.status, "done");
	const conversation = await (await harness.harness(context)).durable.root(context);
	const view = await conversation.context(context);
	const text = JSON.stringify(view);
	assert.ok(text.includes("CUSTOM_NATIVE_API_EXECUTED"));
	assert.ok(!text.includes(KEY));
});
