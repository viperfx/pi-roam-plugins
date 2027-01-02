import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, Session, Workspace, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { makeThing, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { owner, TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { openNativeBroker } from "../broker.server.ts";
import { BrokerOwnership } from "../broker-ownership.server.ts";
import { Fixture, KEY } from "./fixtures/customprovider/contract.ts";

test("server-side broker helper scopes, streams and removes a custom-provider session", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-helper-native-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
	const dataDir = join(dir, "data");
	server = await testServer({ dataDir, plugins: [staged, fixture, TEST_MODEL_PROVIDER] }, context);
	const hasGrantRecord = (workspace: string) => {
		const db = new DatabaseSync(join(dataDir, "steward", "broker-ownership.sqlite"), { readOnly: true });
		try {
			return db.prepare("SELECT workspace FROM broker WHERE workspace = ?").get(workspace) !== undefined;
		} finally {
			db.close();
		}
	};
	const by = await owner(server, context);
	await server.host.root(
		async (ctx) => {
			const things = await ctx.get(Things, {});
			const home = await things.pi({}, ctx);
			const { thing: provider } = await makeThing(
				things,
				Fixture,
				{ workspace: home, name: "Synthetic", input: {}, by: { kind: "person", person: by.person } },
				ctx,
			);
			let checks = 0;
			const secrets: string[] = [];
			const begin = performance.now();
			const broker = await openNativeBroker(
				{
					home,
					person: by.person,
					provider,
					model: "custom-model" as never,
					context: { messages: [{ role: "user", content: "synthetic helper", timestamp: 1 }] },
				},
				ctx,
				{
					onSecrets: (values) => secrets.push(...values),
					host: server!.host,
					verify: async () => {
						checks++;
					},
				},
			);
			const opened = performance.now();
			assert.equal(broker.identity.fingerprint, null);
			assert.equal(hasGrantRecord(broker.identity.session), true);
			const events = [];
			for await (const event of broker.events) events.push(event);
			assert.ok(JSON.stringify(events).includes("CUSTOM_NATIVE_API_EXECUTED"));
			assert.ok(!JSON.stringify(events).includes(KEY));
			assert.ok(checks >= 5);
			assert.ok(secrets.includes(KEY));
			await broker.close();
			t.diagnostic(
				`synthetic broker: open ${Math.round(opened - begin)} ms; stream and close ${Math.round(performance.now() - opened)} ms`,
			);
			assert.deepEqual(await things.archivedOf({ workspaces: [broker.identity.session] }, ctx), []);
			assert.equal(hasGrantRecord(broker.identity.session), false);
			const controller = new AbortController();
			const active = await openNativeBroker(
				{
					home,
					person: by.person,
					provider,
					model: "custom-model" as never,
					context: { messages: [{ role: "user", content: "SYNTHETIC_HOLD_UNTIL_CANCEL", timestamp: 1 }] },
				},
				ctx,
				{ host: server!.host, verify: async () => {}, signal: controller.signal },
			);
			const iterator = active.events[Symbol.asyncIterator]();
			const first = await iterator.next();
			assert.equal(hasGrantRecord(active.identity.session), true);
			assert.equal(first.done, false);
			const runtime = (await server!.host.registry(ServerRuntime, ctx)).value;
			const runner = await runtime.runner(ctx);
			assert.ok(runner);
			await runner.stop(active.identity.session);
			assert.equal(hasGrantRecord(active.identity.session), true);
			const workspace = await ctx.get(Workspace, { workspace: active.identity.session });
			await workspace.hideThing!({ thing: provider, shown: false }, ctx);
			await assert.rejects(runner.start(Session({ session: active.identity.session }), ctx), /worker start refused/);
			const ownership = await ctx.get(BrokerOwnership, {});
			const { generation } = await ownership.ready({}, ctx);
			await assert.rejects(
				ownership.permit({ workspace: active.identity.session, home, generation }, ctx),
				/start already issued/,
			);
			controller.abort();
			await Promise.all([active.close(), active.close()]);
			await iterator.return?.();
			assert.deepEqual(await things.archivedOf({ workspaces: [active.identity.session] }, ctx), []);
			assert.equal(hasGrantRecord(active.identity.session), false);
		},
		withAbortSignal(AbortSignal.timeout(45000), context),
	);
});
