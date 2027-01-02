import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	sessionOf,
	ThingsList,
	until,
	Workspace,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionStart, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	owner,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardBroker } from "../broker.contract.ts";
import { localBrokerProof } from "../broker.local.server.ts";
import { Fixture, KEY } from "./fixtures/customprovider/contract.ts";

test("private native broker executes a non-pi provider's custom request implementation", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-custom-broker-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	let caller: Awaited<ReturnType<typeof testHarness>> | undefined;
	t.after(async () => {
		await caller?.close(context);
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
	const by = await owner(server, context);
	const { place, provider, unapproved } = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const provider = (
			await makeThing(
				things,
				Fixture,
				{ workspace: pi, name: "Custom synthetic provider", input: {}, by: { kind: "person", person: by.person } },
				ctx,
			)
		).thing;
		const unapproved = (
			await makeThing(
				things,
				Fixture,
				{
					workspace: pi,
					name: "Unapproved synthetic provider",
					input: {},
					by: { kind: "person", person: by.person },
				},
				ctx,
			)
		).thing;
		const place = (
			await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: pi,
					name: "Synthetic private broker",
					input: { shared: false, model: null, location: null },
					by: { kind: "person", person: by.person },
				},
				ctx,
			)
		).workspace;
		return { place, provider, unapproved };
	}, context);
	const ownerClient = await server.client(by, context);
	await ownerClient.root(async (ctx) => {
		const workspace = await ctx.get(Workspace, { workspace: place });
		await workspace.setShowsThings!({ shown: false }, ctx);
		await workspace.hideThing!({ thing: provider, shown: true }, ctx);
		const agents = await ctx.get(ThingsList, { workspace: place, kind: AgentKind.name, from: "" });
		const { rows } = await until(
			agents.list,
			(v) => v.rows.length === 1,
			within("private broker's only fixed agent", ctx),
		);
		const agent = await ctx.get(AgentKind.contract, { workspace: place, thing: idOf(AgentKind, rows[0]!)! });
		await agent.setModel!({ model: { provider, model: "custom-model" as never, thinking: "off" } }, ctx);
	}, context);
	caller = await testHarness(
		server,
		{
			plugins: [staged, fixture, builtInPlugin("prompt"), builtInPlugin("providers"), builtInPlugin("mentions")],
			settings: "agent thing",
		},
		context,
	);
	const session = sessionOf(place);
	const limit = withAbortSignal(AbortSignal.timeout(45000), context);
	await caller.host.root(async (ctx) => {
		await assert.rejects(ctx.get(StewardBroker, { session }));
	}, limit);
	const result = await server.host.root(async (ctx) => {
		const start = await ctx.get(SessionStart, { session });
		try {
			const models = await ctx.get(SessionModels, { workspace: place, agents: "own" });
			await until(models.complete, Boolean, within("broker provider list complete", ctx));
			const ids = await until(
				models.providers,
				(values) => values.includes(provider),
				within("custom provider offered", ctx),
			);
			assert.ok(!ids.includes(unapproved));
			const broker = await ctx.get(StewardBroker, { session });
			const args = {
				provider,
				kind: Fixture.name,
				model: "custom-model",
				context: { messages: [{ role: "user", content: "synthetic request", timestamp: 1 }] },
			};
			await assert.rejects(
				localBrokerProof(broker, args, ctx, { challengeOverride: "0".repeat(64), timeoutMs: 2000 }),
			);
			await assert.rejects(
				localBrokerProof(broker, args, ctx, { pathOverride: join(dir, "no-local-socket"), timeoutMs: 2000 }),
			);
			const stalled = {
				...args,
				context: { messages: [{ role: "user", content: "SYNTHETIC_HOLD_UNTIL_CANCEL", timestamp: 1 }] },
			};
			await assert.rejects(localBrokerProof(broker, stalled, ctx, { timeoutMs: 200 }));
			await assert.rejects(localBrokerProof(broker, { ...stalled, stream: true }, ctx, { timeoutMs: 200 }));
			const local = await localBrokerProof(broker, args, ctx);
			const localStream = await localBrokerProof(broker, { ...args, stream: true }, ctx);
			assert.ok(JSON.stringify(localStream).includes("CUSTOM_NATIVE_API_EXECUTED"));
			assert.ok(!JSON.stringify(localStream).includes(KEY));
			assert.ok(JSON.stringify(local).includes("CUSTOM_NATIVE_API_EXECUTED"));
			assert.ok(!JSON.stringify(local).includes(KEY));
			await assert.rejects(localBrokerProof(broker, { ...args, provider: unapproved }, ctx));
			return local as { response: unknown; taskInput: unknown };
		} finally {
			start.release();
		}
	}, limit);
	assert.ok(JSON.stringify(result.response).includes("CUSTOM_NATIVE_API_EXECUTED"), JSON.stringify(result));
	assert.ok(!JSON.stringify(result).includes(KEY));
	assert.deepEqual(Object.keys(result.taskInput as object), ["id"]);
	assert.ok(!JSON.stringify(result.taskInput).includes("synthetic request"));
});
