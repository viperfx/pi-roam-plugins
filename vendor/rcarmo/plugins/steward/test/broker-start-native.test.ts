import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	Session,
	sessionOf,
	until,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	makeThing,
	makeWorkspace,
	OneThing,
	ServerRuntime,
	Things,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { SessionStart } from "@earendil-works/pi-roam/v1/sessions";
import { owner, TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { openNativeBroker } from "../broker.server.ts";
import { BrokerOwnership, BrokerWorkspace, brokerProviderUses } from "../broker-ownership.server.ts";
import { stewardPlugin } from "../plugin.ts";
import { exempt, Locked, Scoped } from "./fixtures/brokerexempt/contract.ts";
import { Fixture, MODEL } from "./fixtures/customprovider/contract.ts";

function entries(dataDir: string): WorkspaceId[] {
	const db = new DatabaseSync(join(dataDir, "steward", "broker-ownership.sqlite"), { readOnly: true });
	try {
		return db
			.prepare("SELECT workspace FROM broker")
			.all()
			.map(({ workspace }) => workspace as WorkspaceId);
	} finally {
		db.close();
	}
}

const deadline = () => withAbortSignal(AbortSignal.timeout(45_000), context);

test("no provider Use before claim, and the runner refuses locked or place-rung providers even with zero models", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-exempt-native-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const admin = join(dir, "admin");
	await mkdir(admin);
	await writeFile(
		join(admin, "pi.json"),
		JSON.stringify({ kinds: { [Locked.name]: { lock: true, value: { enabled: true } } } }),
	);
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
	server = await testServer(
		{
			plugins: [staged, fixture, resolve("plugins/steward/test/fixtures/brokerexempt"), TEST_MODEL_PROVIDER],
			admin: { folder: admin },
		},
		context,
	);
	const active = server;
	const by = await owner(server, context);
	const runtime = (await server.host.registry(ServerRuntime, deadline())).value;
	await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const home = await things.pi({}, ctx);
		const source = { kind: "plugin", plugin: exempt.name } as const;
		const { thing: scoped } = await makeThing(
			things,
			Scoped,
			{ workspace: home, input: {}, name: "Zero-model place-rung provider", by: source },
			ctx,
		);
		const locked = await until((await ctx.get(OneThing, { kind: Locked.name })).thing, (id) => id !== "", ctx);
		const provider = (
			await makeThing(things, Fixture, { workspace: home, input: {}, name: "Synthetic provider", by: source }, ctx)
		).thing;
		const scope = await makeWorkspace(
			things,
			BrokerWorkspace,
			{
				workspace: home,
				input: {},
				name: "Empty before journal",
				by: { kind: "plugin", plugin: stewardPlugin.name },
			},
			ctx,
		);
		const workspace = await ctx.get(Workspace, scope);
		const ownership = await ctx.get(BrokerOwnership, {});
		const { generation } = await ownership.ready({}, ctx);
		const entry = { ...scope, home, generation };
		const session = sessionOf(scope.workspace);
		assert.deepEqual(await brokerProviderUses(scope.workspace, ctx), []);
		assert.deepEqual(entries(active.dataDir), []);
		await ownership.claim(entry, ctx);
		assert.deepEqual(entries(active.dataDir), [scope.workspace]);
		await workspace.setRole!({ party: { kind: "agent", session }, role: "editor" }, ctx);
		assert.deepEqual((await brokerProviderUses(scope.workspace, ctx)).sort(), [scoped, locked].sort());
		await ownership.permit(entry, ctx);
		const runner = await runtime.runner(ctx);
		assert.ok(runner);
		await assert.rejects(runner.start(Session({ session }), ctx), /start without provider Use/);
		await workspace.hideThing!({ thing: scoped, shown: false }, ctx);
		// The actual policy lock ignores or refuses even an explicit hide.
		await workspace.hideThing!({ thing: locked, shown: false }, ctx).catch(() => {});
		assert.deepEqual(await brokerProviderUses(scope.workspace, ctx), [locked]);
		await assert.rejects(runner.start(Session({ session }), ctx), /start without provider Use/);
		assert.equal(Object.hasOwn(await active.workers(ctx), session), false);
		await ownership.clean(entry, ctx);
		assert.deepEqual(entries(active.dataDir), []);
		let failedScope: WorkspaceId | undefined;
		await assert.rejects(
			openNativeBroker(
				{
					home,
					person: by.person,
					provider,
					model: MODEL.id as never,
					context: { messages: [{ role: "user", content: "no native call", timestamp: 1 }] },
				},
				ctx,
				{
					host: active.host,
					verify: async () => {
						failedScope ??= entries(active.dataDir)[0];
					},
				},
			),
			/unexpected provider Use/,
		);
		assert.ok(failedScope);
		assert.equal((await ctx.get(WorkspaceKindOf, { workspace: failedScope })).kind.value, null);
		assert.deepEqual(entries(active.dataDir), []);
	}, deadline());
});

test("aborting broker setup just after the role claim cuts the scope without starting a worker", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-claim-abort-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
	server = await testServer({ plugins: [staged, fixture, TEST_MODEL_PROVIDER] }, context);
	const active = server;
	const by = await owner(server, context);
	await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const home = await things.pi({}, ctx);
		const { thing: provider } = await makeThing(
			things,
			Fixture,
			{ workspace: home, input: {}, name: "Synthetic", by: { kind: "person", person: by.person } },
			ctx,
		);
		const controller = new AbortController();
		let scope: WorkspaceId | undefined;
		await assert.rejects(
			openNativeBroker(
				{
					home,
					person: by.person,
					provider,
					model: MODEL.id as never,
					context: { messages: [{ role: "user", content: "abort before native start", timestamp: 1 }] },
				},
				ctx,
				{
					host: active.host,
					signal: controller.signal,
					verify: async () => {
						scope ??= entries(active.dataDir)[0];
						if (scope) controller.abort(new Error("synthetic claim cancellation"));
						controller.signal.throwIfAborted();
					},
				},
			),
			/synthetic claim cancellation/,
		);
		assert.ok(scope);
		assert.deepEqual(entries(active.dataDir), []);
		assert.equal((await ctx.get(WorkspaceKindOf, { workspace: scope })).kind.value, null);
		assert.equal(Object.hasOwn(await active.workers(ctx), scope), false);
	}, deadline());
});

test("without Steward a trusted server can start an orphan, but the ordinary route still refuses it", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-disabled-native-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	let original: typeof server;
	t.after(async () => {
		await server?.close(context);
		await original?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const staged = join(dir, "catalogue");
	const dataDir = join(dir, "data");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
	server = await testServer({ dataDir, plugins: [staged, fixture, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(server, context);
	const saved = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const home = await things.pi({}, ctx);
		const { thing: provider } = await makeThing(
			things,
			Fixture,
			{ workspace: home, input: {}, name: "Synthetic", by: { kind: "person", person: by.person } },
			ctx,
		);
		const { workspace } = await makeWorkspace(
			things,
			BrokerWorkspace,
			{ workspace: home, name: "Interrupted broker", input: {}, by: { kind: "plugin", plugin: stewardPlugin.name } },
			ctx,
		);
		const session = sessionOf(workspace);
		const ownership = await ctx.get(BrokerOwnership, {});
		const { generation } = await ownership.ready({}, ctx);
		await ownership.claim({ workspace, home, generation }, ctx);
		const scope = await ctx.get(Workspace, { workspace });
		await scope.setRole!({ party: { kind: "agent", session }, role: "editor" }, ctx);
		await scope.hideThing!({ thing: provider, shown: true }, ctx);
		assert.deepEqual(await brokerProviderUses(workspace, ctx), [provider]);
		// Simulate a crash after enabling Use, without writing any model choice
		// or Durable task. The still-running old fixture must not claim this row.
		const db = new DatabaseSync(join(dataDir, "steward", "broker-ownership.sqlite"));
		try {
			db.prepare("UPDATE broker SET generation = ? WHERE workspace = ?").run("interrupted-generation", workspace);
		} finally {
			db.close();
		}
		return { workspace, session, provider };
	}, deadline());
	original = server;
	await original.stop(deadline());
	server = await testServer({ dataDir, plugins: [fixture, TEST_MODEL_PROVIDER] }, context);
	const browser = await server.client(await owner(server, context), context);
	await assert.rejects(
		browser.root((ctx) => ctx.get(SessionStart, { session: saved.session }), deadline()),
		/no access to this session/,
	);
	await server.host.root(async (ctx) => {
		assert.deepEqual(await brokerProviderUses(saved.workspace, ctx), [saved.provider]);
		const started = await ctx.get(SessionStart, { session: saved.session });
		started.release();
	}, deadline());
});
