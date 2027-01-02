import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	callerKeyOf,
	BACKGROUND_CONTEXT as context,
	idOf,
	Session,
	sessionOf,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import * as serverApi from "@earendil-works/pi-roam/v1/server";
import { makeThing, makeWorkspace, ServerRuntime, Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionStart, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner,
	Place,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { BrokerOwnership, BrokerWorkspace } from "../broker-ownership.server.ts";
import { stewardPlugin } from "../plugin.ts";
import { Fixture } from "./fixtures/customprovider/contract.ts";

const beforeCrash = "fixture-previous-broker-generation";
const workerRefusals = Reflect.get(serverApi, "WorkerRefusals") as typeof serverApi.WorkerRefusals | undefined;

function rows(path: string) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		return db
			.prepare("SELECT workspace, home, generation FROM broker ORDER BY workspace")
			.all()
			.map((row) => ({ ...row }));
	} finally {
		db.close();
	}
}

test("journaled brokers stay fenced; restart reaps only the exact old scope and preserves moved and unrelated sessions", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-ownership-native-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const dataDir = join(dir, "data");
	const ledger = join(dataDir, "steward", "broker-ownership.sqlite");
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
	server = await testServer({ dataDir, plugins: [staged, fixture, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	const by = await owner(server, context);
	const deadline = () => withAbortSignal(AbortSignal.timeout(45_000), context);
	const ids = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const home = await things.pi({}, ctx);
		const folder = (
			await makeWorkspace(
				things,
				Place,
				{ workspace: home, name: "Another folder", input: {}, by: { kind: "person", person: by.person } },
				ctx,
			)
		).workspace;
		const provider = (
			await makeThing(
				things,
				Fixture,
				{ workspace: home, name: "Synthetic provider", input: {}, by: { kind: "person", person: by.person } },
				ctx,
			)
		).thing;
		const fresh = () =>
			makeWorkspace(
				things,
				BrokerWorkspace,
				{ workspace: home, name: "Same name", input: {}, by: { kind: "plugin", plugin: stewardPlugin.name } },
				ctx,
			);
		const ownership = await ctx.get(BrokerOwnership, {});
		const { generation } = await ownership.ready({}, ctx);
		const { workspace: stale } = await fresh();
		const staleRef = await ctx.get(Workspace, { workspace: stale });
		assert.equal(staleRef.info.value.present, true);
		assert.equal(staleRef.info.value.showsThings, false);
		assert.equal(staleRef.info.value.private, true);
		const local = await ctx.get(ThingsList, { workspace: stale, kind: AgentKind.name, from: "" });
		const { rows: agents } = await until(local.list, ({ rows }) => rows.length === 1, ctx);
		const agent = await ctx.get(AgentKind.contract, { workspace: stale, thing: idOf(AgentKind, agents[0]!)! });
		assert.equal(agent.model?.value, null);
		const use = () =>
			things.answerOf(
				{ workspace: stale, thing: provider, callerKey: callerKeyOf({ kind: "agent", session: sessionOf(stale) }) },
				ctx,
			);
		assert.equal((await use())?.ticks.includes("use") ?? false, false);
		assert.deepEqual(rows(ledger), []);
		await ownership.claim({ workspace: stale, home, generation }, ctx);
		assert.deepEqual(rows(ledger), [{ workspace: stale, home, generation }]);
		await staleRef.setRole!({ party: { kind: "agent", session: sessionOf(stale) }, role: "editor" }, ctx);
		await staleRef.hideThing!({ thing: provider, shown: true }, ctx);
		assert.equal((await use())?.ticks.includes("use"), true);
		await assert.rejects(
			ownership.clean({ workspace: stale, home, generation: beforeCrash }, ctx),
			/generation changed/,
		);
		assert.equal((await use())?.ticks.includes("use"), true, "a different generation cannot wipe out a live scope");
		const { workspace: moved } = await fresh();
		await ownership.claim({ workspace: moved, home, generation }, ctx);
		const movedRef = await ctx.get(Workspace, { workspace: moved });
		await movedRef.setRole!({ party: { kind: "agent", session: sessionOf(moved) }, role: "editor" }, ctx);
		await movedRef.hideThing!({ thing: provider, shown: true }, ctx);
		const parent = await ctx.get(Workspace, { workspace: home });
		await parent.moveWorkspace!({ workspace: moved, to: folder }, ctx);
		const { workspace: closed } = await fresh();
		await ownership.claim({ workspace: closed, home, generation }, ctx);
		const { workspace: orphan } = await fresh();
		const nativeRunner = await (await server!.host.registry(ServerRuntime, ctx)).value.runner(ctx);
		assert.ok(nativeRunner);
		await assert.rejects(
			nativeRunner.start(Session({ session: sessionOf(orphan) }), ctx),
			/broker ownership unavailable/,
		);
		await assert.rejects(
			nativeRunner.start(Session({ session: sessionOf(stale) }), ctx),
			/start without provider Use/,
		);
		const { workspace: ordinary } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: home,
				name: "Same name",
				input: { shared: false, location: null, model: null },
				by: { kind: "person", person: by.person },
			},
			ctx,
		);
		const { workspace: wrongKind } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: home,
				name: "Ledger kind mismatch",
				input: { shared: false, location: null, model: null },
				by: { kind: "person", person: by.person },
			},
			ctx,
		);
		return { home, folder, generation, stale, moved, closed, orphan, ordinary, wrongKind, provider };
	}, deadline());
	const client = await server.client(by, context);
	if (workerRefusals) {
		const refused = (await server.host.registry(workerRefusals, deadline())).value;
		assert.equal(refused[sessionOf(ids.stale)]?.key, "brokerPrivate");
		assert.equal(refused[sessionOf(ids.moved)]?.key, "brokerPrivate");
		assert.equal(refused[sessionOf(ids.orphan)], undefined);
	}
	await assert.rejects(
		client.root((ctx) => ctx.get(SessionStart, { session: sessionOf(ids.stale) }), deadline()),
		/no access to this session/,
	);
	const other = await testHarness(server, { plugins: [staged] }, context);
	try {
		await assert.rejects(
			other.host.root((ctx) => ctx.get(SessionStart, { session: sessionOf(ids.stale) }), deadline()),
			/worker reaches no other session/,
		);
	} finally {
		await other.close(context);
	}
	assert.equal(
		Object.hasOwn(await server.workers(context), ids.stale),
		false,
		"the refused ordinary route must not start a worker",
	);
	// Stand in for a process killed after publishing Use. Preserve those two
	// old rows across TestServer's graceful stop. A graceful stop may also
	// retain in-flight records if the host closes before their cleanup runs.
	const db = new DatabaseSync(ledger);
	try {
		db.prepare("UPDATE broker SET generation = ? WHERE workspace IN (?, ?)").run(beforeCrash, ids.stale, ids.moved);
		db.prepare("INSERT INTO broker (workspace, home, generation) VALUES (?, ?, ?)").run(
			ids.wrongKind,
			ids.home,
			beforeCrash,
		);
	} finally {
		db.close();
	}
	server = await server.restart(deadline());
	await server.host.root(async (ctx) => {
		const ownership = await ctx.get(BrokerOwnership, {});
		const { generation } = await ownership.ready({}, ctx);
		assert.notEqual(generation, ids.generation);
		const kind = async (workspace: WorkspaceId) => (await ctx.get(WorkspaceKindOf, { workspace })).kind.value;
		assert.equal(await kind(ids.stale), null);
		assert.equal(await kind(ids.closed), null);
		assert.equal(await kind(ids.ordinary), SessionWorkspace.name);
		assert.equal(await kind(ids.wrongKind), SessionWorkspace.name);
		const ordinaryStart = await ctx.get(SessionStart, { session: sessionOf(ids.ordinary) });
		ordinaryStart.release();
		const nativeRunner = await (await server!.host.registry(ServerRuntime, ctx)).value.runner(ctx);
		assert.ok(nativeRunner);
		await assert.rejects(
			nativeRunner.start(Session({ session: sessionOf(ids.moved) }), ctx),
			/start without provider Use|broker ownership unavailable/,
		);
		await assert.rejects(
			nativeRunner.start(Session({ session: sessionOf(ids.wrongKind) }), ctx),
			/worker start refused/,
		);
		assert.equal(await kind(ids.orphan), BrokerWorkspace.name);
		assert.equal(await kind(ids.moved), BrokerWorkspace.name);
		const moved = await ctx.get(Workspace, { workspace: ids.moved });
		assert.equal(moved.info.value.parent, ids.folder);
		const orphan = await ctx.get(Workspace, { workspace: ids.orphan });
		assert.equal(orphan.info.value.present, true);
		assert.equal(orphan.info.value.showsThings, false);
		const things = await ctx.get(Things, {});
		const access = await things.answerOf(
			{
				workspace: ids.orphan,
				thing: ids.provider,
				callerKey: callerKeyOf({ kind: "agent", session: sessionOf(ids.orphan) }),
			},
			ctx,
		);
		assert.equal(access?.ticks.includes("use") ?? false, false, "an unwritten workspace is harmless after restart");
		assert.deepEqual(
			rows(ledger),
			[ids.moved, ids.wrongKind].sort().map((workspace) => ({ workspace, home: ids.home, generation: beforeCrash })),
		);
	}, deadline());
	const restartedClient = await server.client(by, context);
	if (workerRefusals) {
		const recovered = (await server.host.registry(workerRefusals, deadline())).value;
		assert.equal(recovered[sessionOf(ids.moved)]?.key, "brokerPrivate");
		assert.equal(recovered[sessionOf(ids.wrongKind)]?.key, "brokerPrivate");
		assert.equal(recovered[sessionOf(ids.stale)], undefined);
		await assert.rejects(
			restartedClient.root((ctx) => ctx.get(SessionStart, { session: sessionOf(ids.wrongKind) }), deadline()),
			/worker can.t run|private Steward/,
		);
	}
	await assert.rejects(
		restartedClient.root((ctx) => ctx.get(SessionStart, { session: sessionOf(ids.moved) }), deadline()),
		/no access to this session/,
	);
	assert.equal(Object.hasOwn(await server.workers(context), ids.moved), false);
});
