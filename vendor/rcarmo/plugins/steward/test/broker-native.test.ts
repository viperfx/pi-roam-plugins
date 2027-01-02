import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionStart, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardBroker } from "../broker.contract.ts";
import { localBrokerProof } from "../broker.local.server.ts";

test("private native broker executes exactly the requested provider with no durable transcript", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-broker-proof-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	let harness: Awaited<ReturnType<typeof testHarness>> | undefined;
	t.after(async () => {
		await harness?.close(context);
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	t.mock.method(globalThis, "fetch", async () => {
		throw new Error("network disabled");
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	server = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	harness = await testHarness(
		server,
		{
			plugins: [staged, builtInPlugin("prompt"), builtInPlugin("providers"), builtInPlugin("mentions")],
			settings: "agent thing",
		},
		context,
	);
	const ownerClient = await server.client(await owner(server, context), context);
	await ownerClient.root(async (ctx) => {
		const ws = await ctx.get(Workspace, { workspace: harness!.workspace });
		await ws.setPrivate!({ private: true }, ctx);
	}, context);
	const target = await server.host.root(async (ctx) => {
		const models = await ctx.get(SessionModels, { workspace: harness!.workspace, agents: "own" });
		await until(models.providers, (ids) => ids.length > 0, within("fixture models", ctx));
		const rows = await models.list!({}, ctx);
		const row = rows.find((row) => row.models.length > 0);
		assert.ok(row);
		return { provider: row.provider, model: row.models[0]!.model, kind: "pi.test-model-provider.faux" };
	}, context);
	const root = await (await harness.harness(context)).durable.root(context);
	const beforeWork = await (await harness.harness(context)).durable.inspect(context);
	assert.deepEqual(beforeWork.tasks, []);
	const before = await root.context(context);
	assert.deepEqual(before.entries, []);
	const args = {
		...target,
		context: { messages: [{ role: "user", content: "SYNTHETIC BROKER PAYLOAD", timestamp: 1 }] },
	};
	const deadline = withAbortSignal(AbortSignal.timeout(45000), context);
	await assert.rejects(
		ownerClient.root(async (ctx) => ctx.get(StewardBroker, { session: harness!.session }), deadline),
	);
	const outsider = await server.client(await person(server, { name: "Broker outsider" }, context), context);
	await assert.rejects(outsider.root(async (ctx) => ctx.get(StewardBroker, { session: harness!.session }), deadline));
	await assert.rejects(
		harness.host.root(async (ctx) => ctx.get(StewardBroker, { session: harness!.session }), deadline),
	);
	const finished = await server.host.root(async (ctx) => {
		const broker = await ctx.get(StewardBroker, { session: harness!.session });
		const wasRefused = (error: unknown) =>
			error instanceof Error && error.name !== "TimeoutError" && error.name !== "AbortError";
		await assert.rejects(localBrokerProof(broker, { ...args, model: "wrong-model" }, ctx), wasRefused);
		await assert.rejects(localBrokerProof(broker, { ...args, provider: "wrong-provider" }, ctx), wasRefused);
		const result = (await localBrokerProof(broker, args, ctx)) as { response: unknown; taskInput: unknown };
		assert.ok(JSON.stringify(result).includes('"text":"ok"'));
		return result;
	}, deadline);
	assert.deepEqual(Object.keys(finished.taskInput as object), ["id"]);
	assert.ok(!JSON.stringify(finished.taskInput).includes("SYNTHETIC BROKER PAYLOAD"));

	const after = await root.context(context);
	assert.deepEqual(after.entries, []);
	assert.ok(!JSON.stringify(after).includes("SYNTHETIC BROKER PAYLOAD"));
});

test("server provisions a private broker session and reaches its native worker", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-broker-process-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	server = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(server, context);
	const place = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		return (
			await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: pi,
					name: "Disposable broker",
					input: { shared: false, model: null, location: null },
					by: { kind: "person", person: by.person },
				},
				ctx,
			)
		).workspace;
	}, context);
	const provider = await testModelProvider(server, { workspace: place, by, script: ["native broker proof"] }, context);
	const ownerClient = await server.client(by, context);
	await ownerClient.root(async (ctx) => {
		const agents = await ctx.get(ThingsList, { workspace: place, kind: AgentKind.name, from: "" });
		const { rows } = await until(agents.list, (value) => value.rows.length === 1, within("broker agent", ctx));
		const agent = await ctx.get(AgentKind.contract, { workspace: place, thing: idOf(AgentKind, rows[0]!)! });
		await agent.setModel!({ model: { provider, model: "faux-1" as never, thinking: "off" } }, ctx);
	}, context);
	const session = sessionOf(place);
	const deadline = withAbortSignal(AbortSignal.timeout(45000), context);
	await server.host.root(async (ctx) => {
		const started = await ctx.get(SessionStart, { session });
		try {
			const models = await ctx.get(SessionModels, { workspace: place, agents: "own" });
			await until(models.providers, (ids) => ids.includes(provider), within("native provider", ctx));
			const broker = await ctx.get(StewardBroker, { session });
			const result = (await localBrokerProof(
				broker,
				{
					provider,
					kind: "pi.test-model-provider.faux",
					model: "faux-1",
					context: { messages: [{ role: "user", content: "native synthetic message", timestamp: 1 }] },
				},
				ctx,
			)) as { response: unknown; taskInput: unknown };
			assert.ok(JSON.stringify(result.response).includes("native broker proof"));
			assert.deepEqual(Object.keys(result.taskInput as object), ["id"]);
		} finally {
			started.release();
		}
	}, deadline);
});
