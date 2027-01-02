import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, until, Workspace, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardModels, StewardProxy } from "../contract.ts";
import { Fixture, fixturePlugin } from "./fixtures/customprovider/contract.ts";

test("revoking a real broker's delegator aborts the native provider and removes its workspace", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-revocation-native-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	let harness: Awaited<ReturnType<typeof testHarness>> | undefined;
	t.after(async () => {
		await harness?.close(context);
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
	server = await testServer({ plugins: [staged, fixture, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(server, context),
		client = await server.client(by, context);
	const { home, upstream } = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const home = await things.pi({}, ctx);
		const { thing: upstream } = await makeThing(
			things,
			Fixture,
			{ workspace: home, name: "Synthetic", input: {}, by: { kind: "person", person: by.person } },
			ctx,
		);
		return { home, upstream };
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
	const delegate = await person(server, { name: "Broker delegator", in: [workspace], role: "admin" }, context);
	const store = await thingsStore(server.host, context);
	const source = { kind: "plugin", plugin: fixturePlugin.name } as const;
	const role = (role: "admin" | "viewer") =>
		store.setRole(
			{ workspace: home, party: { kind: "person", person: delegate.person }, role, source, by: source },
			context,
		);
	await role("admin");
	const steward = await client.root(async (ctx) => {
		const at = await ctx.get(Workspace, { workspace });
		return (await at.makeThing!({ kind: StewardModels.name, name: "Scoped", input: {} }, ctx)).thing;
	}, context);
	const delegateClient = await server.client(delegate, context);
	await delegateClient.root(async (ctx) => {
		const ref = await ctx.get(StewardModels.contract, { workspace, thing: steward });
		await ref.setUpstream!({ upstream }, ctx);
		await ref.setWhitelist!({ whitelist: [{ model: "custom-model" as never }] }, ctx);
	}, context);
	await harness.host.root(async (ctx) => {
		const models = await ctx.get(SessionModels, { workspace, agents: "own" });
		await until(models.providers, (ids) => ids.includes(steward as never), within("Steward offered", ctx));
	}, context);
	const before = new Set(Object.keys(await server.workers(context)));
	const marker = join(dir, "signal");
	const deadline = AbortSignal.timeout(30000);
	const waitText = async (wanted: string) => {
		for (;;) {
			const value = await readFile(marker, "utf8").catch(() => "");
			if (deadline.aborted) throw new Error(`waiting for ${wanted}; marker=${JSON.stringify(value)}`);
			if (value.includes(wanted)) return;
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	let brokerSession = "";
	await harness.host.root(
		async (ctx) => {
			const proxy = await ctx.get(StewardProxy, { meta: steward });
			const { requestId } = await proxy.start(
				{
					model: "custom-model" as never,
					context: {
						messages: [{ role: "user", content: `SYNTHETIC_HOLD_UNTIL_CANCEL ${marker}`, timestamp: 1 }],
					},
				},
				ctx,
			);
			await waitText("started");
			const workers = await server!.workers(context);
			const extra = Object.keys(workers).filter((id) => !before.has(id));
			assert.equal(extra.length, 1);
			brokerSession = extra[0]!;
			const first = await proxy.events({ requestId, cursor: 0 }, ctx);
			assert.ok(
				first.events.some(
					(event) => event && typeof event === "object" && "type" in event && event.type === "start",
				),
			);
			await role("viewer");
			await waitText("aborted");
		},
		withAbortSignal(deadline, context),
	);
	assert.ok(brokerSession);
	await server.host.root(
		async (ctx) => {
			const things = await ctx.get(Things, {});
			for (;;) {
				deadline.throwIfAborted();
				if ((await things.archivedOf({ workspaces: [brokerSession as never] }, ctx)).length === 0) break;
				await new Promise((r) => setTimeout(r, 20));
			}
		},
		withAbortSignal(deadline, context),
	);
});
