import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	constant,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	editor,
	forbidden,
	obj,
	plugin,
	until,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelInfo,
	ModelProvider,
	type ProviderTypeId,
	SessionModels,
} from "@earendil-works/pi-roam/v1/providers";
import { Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import {
	builtInPlugin,
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardAccountAccess, StewardMasking } from "../../../shared/steward-contract.ts";
import { StewardModels } from "../contract.ts";

const ENDPOINT = "http://127.0.0.1:9/steward-fixture/v1";
const KEY = "synthetic-steward-key-a5e7";
const HEADER_VALUE = "synthetic-steward-header-d18a";
const DEFINITION_HEADER = "synthetic-steward-definition-h9b3";
const ALLOWED = ids.model("fixture-chat");
const MASKED = ids.model("fixture-masked");

// A plain ModelProvider stand-in, installed only as a testServer facet. It uses no
// private binding API and never authorizes as a worker or browser principal.
const fixturePlugin = plugin("pi.providers");
const FixtureRows = fixturePlugin.local("steward-fixture-rows", {
	version: 1,
	params: {},
	members: { rows: ModelRows },
});
const FixtureProvider = fixturePlugin.thing("steward-fixture", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	input: obj({}),
	ticks: {},
});
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const MODEL_INFO: ModelInfo[] = [ALLOWED, MASKED].map((model) => ({
	model,
	name: model,
	reasoning: false,
	thinkingLevels: ["off"],
	contextWindow: 16_384,
	cost: COST,
}));
let enterAuth: (() => void) | undefined;
let resumeAuth: Promise<void> | undefined;
const fixtureUpstream = defineFacet((host, self) => {
	host.serve(FixtureRows, (_params, self) => ({ rows: modelRows(self, constant(MODEL_INFO)) }));
	thingServer(host, FixtureProvider, {
		implement: ({ caller, self }) => ({
			info: constant({
				providerType: "steward-fixture" as ProviderTypeId,
				providerName: "Fixture upstream",
				method: "api_key",
				status: "signedIn",
				catalog: { kind: "listed" },
			}),
			models: self.list("models", self.get(FixtureRows, {}).rows).value,
			modelsRefreshedAt: constant({ kind: "never" }),
			promptCache: constant({ ...DEFAULT_PROMPT_CACHE, warm: false }),
			authorize: async () => {
				if (caller.kind !== "server") throw forbidden("Fixture upstream authorizes server code only");
				return { auth: { apiKey: KEY, headers: { "x-fixture-auth": HEADER_VALUE } }, env: {}, source: "Fixture" };
			},
			signInAgain: async () => null,
			refreshModels: async () => null,
			setPromptCache: async () => DEFAULT_PROMPT_CACHE,
		}),
	});
	self.contribute(ModelDefinitions, [
		{
			kind: FixtureProvider.name,
			definition: async (_provider, model) => {
				enterAuth?.();
				await resumeAuth;
				const offered = MODEL_INFO.find((value) => value.model === model);
				if (!offered) return undefined;
				return {
					id: model,
					name: offered.name,
					provider: "steward-fixture",
					api: "openai-completions",
					baseUrl: ENDPOINT,
					reasoning: false,
					input: ["text"],
					contextWindow: offered.contextWindow,
					maxTokens: 1024,
					headers: { "x-fixture-definition": DEFINITION_HEADER },
					cost: COST,
				};
			},
		},
	]);
});

for (const mutation of ["revoke", "move"] as const)
	test(`delegation requires both Manage and Share and refuses ${mutation}`, async (t) => {
		const root = await mkdtemp(join(tmpdir(), "steward-delegation-"));
		let server: Awaited<ReturnType<typeof testServer>> | undefined;
		let harness: Awaited<ReturnType<typeof testHarness>> | undefined;
		t.after(async () => {
			await harness?.close(context);
			await server?.close(context);
			await rm(root, { force: true, recursive: true });
		});
		let requests = 0;
		t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			if (request.url === `${ENDPOINT}/chat/completions`) requests++;
			return new Response("network disabled", { status: 418 });
		});
		const staged = join(root, "catalogue");
		await stagePlugin(staged, "steward");
		server = await testServer(
			{
				plugins: [staged, TEST_MODEL_PROVIDER],
				facets: [{ name: "fixture.steward-upstream", facet: fixtureUpstream }],
			},
			context,
		);
		const by = await owner(server, context);
		const client = await server.client(by, context);
		const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const upstream = await client.root(async (ctx) => {
			const at = await ctx.get(Workspace, { workspace: pi });
			return (await at.makeThing!({ kind: FixtureProvider.name, name: "Fixture upstream", input: {} }, ctx)).thing;
		}, context);
		harness = await testHarness(
			server,
			{
				plugins: [staged, builtInPlugin("prompt"), builtInPlugin("providers"), builtInPlugin("mentions")],
				settings: "agent thing",
			},
			context,
		);
		const workspace = harness.workspace;
		const admin = await person(server, { name: "Delegator", in: [workspace], role: "admin" }, context);
		const store = await thingsStore(server.host, context);
		const source = { kind: "plugin", plugin: fixturePlugin.name } as const;
		const homeRole = (value: "viewer" | "admin") =>
			store.setRole(
				{ workspace: pi, party: { kind: "person", person: admin.person }, role: value, source, by: source },
				context,
			);
		await homeRole("viewer");
		const role = async (value: "viewer" | "admin") =>
			store.setRole(
				{
					workspace: pi,
					thing: upstream,
					party: { kind: "person", person: admin.person },
					role: value,
					source,
					by: source,
				},
				context,
			);
		await role("viewer");
		const steward = await client.root(async (ctx) => {
			const at = await ctx.get(Workspace, { workspace });
			return (await at.makeThing!({ kind: StewardModels.name, name: "Scoped Steward", input: {} }, ctx)).thing;
		}, context);
		const delegator = await server.client(admin, context);
		await delegator.root(async (ctx) => {
			const ref = await ctx.get(StewardModels.contract, { workspace, thing: steward });
			await assert.rejects(ref.setUpstream!({ upstream }, ctx));
		}, context);
		await role("admin");
		await delegator.root(async (ctx) => {
			const ref = await ctx.get(StewardModels.contract, { workspace, thing: steward });
			await assert.rejects(
				ref.setUpstream!({ upstream }, ctx),
				"Manage on the provider does not grant Share at its home",
			);
		}, context);
		await homeRole("admin");
		await delegator.root(async (ctx) => {
			const ref = await ctx.get(StewardModels.contract, { workspace, thing: steward });
			await ref.setUpstream!({ upstream }, ctx);
			await ref.setWhitelist!({ whitelist: [{ model: ALLOWED }] }, ctx);
		}, context);
		await harness.host.root(async (ctx) => {
			const models = await ctx.get(SessionModels, { workspace, agents: "own" });
			await until(models.providers, (ids) => ids.includes(steward as never), within("Steward available", ctx));
		}, context);
		const blockedDuringDefinition = async (change: () => Promise<unknown>) => {
			let entered!: () => void;
			const enteredPromise = new Promise<void>((resolve) => {
				entered = resolve;
			});
			let release!: () => void;
			resumeAuth = new Promise<void>((resolve) => {
				release = resolve;
			});
			enterAuth = entered;
			try {
				await harness!.host.root(async (ctx) => {
					const models = await ctx.get(SessionModels, { workspace, agents: "own" });
					const pending = models.definition!({ provider: steward as never, model: ALLOWED }, ctx);
					await Promise.race([
						enteredPromise,
						new Promise<never>((_, reject) =>
							setTimeout(() => reject(new Error("definition not reached")), 10000),
						),
					]);
					// Verify the same ready binding before and after the synthetic grant change.
					await server!.host.root(async (root) => {
						const hook = await root.get(StewardMasking, {});
						const entry = (await hook.list({ workspace }, root)).entries.find((item) => item.meta === steward);
						assert.equal(entry?.state, "ready");
						const binding = { meta: steward, workspace, upstream, revision: entry!.revision };
						const access = await root.get(StewardAccountAccess, {});
						assert.deepEqual(await access.verify(binding, root), { upstreamHome: pi });
						await change();
						const revoked = await access.verify(binding, root).catch(() => null);
						assert.equal(revoked?.upstreamHome, undefined);
					}, context);
					release();
					await assert.rejects(pending);
					assert.equal(requests, 0);
				}, context);
			} finally {
				enterAuth = undefined;
				resumeAuth = undefined;
				release();
			}
		};
		if (mutation === "revoke") await blockedDuringDefinition(() => homeRole("viewer"));
		else
			await blockedDuringDefinition(() =>
				client.root(async (ctx) => {
					const destination = await ctx.get(Workspace, { workspace });
					await destination.moveThing!({ thing: upstream, from: pi }, ctx);
				}, context),
			);
	});
