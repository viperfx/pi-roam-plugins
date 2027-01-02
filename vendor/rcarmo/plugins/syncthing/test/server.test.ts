import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type ShownPart, ShownThings } from "@earendil-works/pi-roam/v1/harness";
import {
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { SyncService, SyncthingPaneClose } from "../contract.ts";

it("runs both pane tools in Code Mode without granting viewers or workers sync access", async (test) => {
	const dir = await mkdtemp(join(tmpdir(), "st-pane-tools-"));
	test.after(() => rm(dir, { recursive: true, force: true }));
	const pluginDir = await stagePlugin(dir, "syncthing");
	process.env.PI_SYNCTHING_BIN = join(dir, "missing-syncthing");
	const server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const admin = await server.client(await owner(server, context), context);
		await admin.root(async (ctx) => {
			const service = await ctx.get(SyncService, {});
			await assert.rejects(service.status({}, ctx), /Syncthing is unavailable/);
		}, context);
		const harness = await testHarness(server, { plugins: [pluginDir, TEST_PLACES] }, context);
		try {
			const { session } = harness;
			const viewer = await server.client(
				await person(server, { name: "Viewer", in: [harness.workspace], role: "viewer" }, context),
				context,
			);
			const outsider = await server.client(await person(server, { name: "Outsider" }, context), context);
			await assert.rejects(
				outsider.root((call) => call.get(SyncthingPaneClose, { session }), context),
				/access/i,
			);
			await assert.rejects(
				viewer.root((call) => call.get(SyncService, {}), context),
				/owner/i,
			);
			await assert.rejects(
				server.host.root((call) => call.get(SyncService, {}), context, { principal: { kind: "worker", session } }),
				/owner/i,
			);
			await viewer.root(async (call) => {
				const close = await call.get(SyncthingPaneClose, { session });
				assert.ok(close.requested, "session viewers can subscribe to layout requests");
			}, context);
			await harness.host.root(async (call) => {
				const shown = await call.get(ShownThings, { session });
				const close = await call.get(SyncthingPaneClose, { session });
				assert.ok(shown.shownPart);
				assert.ok(close.requested);
				const opens = Promise.withResolvers<ShownPart>();
				const closes = Promise.withResolvers<{ id: number }>();
				const opened = await shown.shownPart.on(({ value }) => opens.resolve(value), call);
				const closed = await close.requested.on(({ value }) => closes.resolve(value), call);
				try {
					harness.respond([
						() =>
							fauxAssistantMessage(
								fauxToolCall(CODEMODE_TOOL_NAME, {
									code: `return {
										open: await tools.rcarmo__syncthing__pane__open({}),
										close: await tools.rcarmo__syncthing__pane__close({})
									};`,
								}),
								{ stopReason: "toolUse" },
							),
						() => fauxAssistantMessage("Done."),
					]);
					assert.equal((await harness.ask("Open and close Syncthing", call)).status, "done");
					const result = harness.results().at(-1);
					assert.ok(result && !result.isError, result?.text);
					assert.match(result.text, /"opened":\s*true/);
					assert.match(result.text, /"requested":\s*true/);
					let deadline: ReturnType<typeof setTimeout> | undefined;
					try {
						const events = await Promise.race([
							Promise.all([opens.promise, closes.promise]),
							new Promise<never>((_, reject) => {
								deadline = setTimeout(() => reject(new Error("Missing live open or close event")), 2000);
							}),
						]);
						assert.deepEqual(events, [{ part: "rcarmo.syncthing.pane", value: "" }, { id: 1 }]);
					} finally {
						clearTimeout(deadline);
					}
				} finally {
					await opened.stop();
					await closed.stop();
				}
			}, context);
			assert.deepEqual(harness.errors, []);
			assert.deepEqual(server.errors, []);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});
