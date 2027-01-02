import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, sessionOf, Workspace } from "@earendil-works/pi-roam/v1";
import { owner, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { CounterKind } from "../contract.ts";

it("reads and increments only counters the session has the right tick for", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "sample-worker-"));
	t.after(() => rm(root, { force: true, recursive: true }));
	const plugin = await stagePlugin(root, "sample");
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const harness = await testHarness(server, { plugins: [plugin] }, ctx);
		try {
			const admin = await server.client(await owner(server, ctx), ctx);
			const thing = await admin.root(async (call) => {
				const workspace = await call.get(Workspace, { workspace: harness.workspace });
				return (await workspace.makeThing!({ kind: CounterKind.name, name: "Visits", input: {} }, call)).thing;
			}, ctx);
			async function run(code: string) {
				harness.respond([
					fauxAssistantMessage(fauxToolCall(CODEMODE_TOOL_NAME, { code }), { stopReason: "toolUse" }),
					fauxAssistantMessage("Checked."),
				]);
				assert.equal((await harness.ask(t.name, ctx)).status, "done");
				const result = harness.results().at(-1);
				assert.ok(result && !result.isError, result?.text);
				return JSON.parse(result.text.slice(result.text.indexOf("{")));
			}
			const tools = `
				const args = { thing: ${JSON.stringify(thing)} };
				const read = tools.rcarmo__sample__counter__read;
				const increment = tools.rcarmo__sample__counter__increment;
			`;
			assert.deepEqual(
				await run(`${tools}
				const before = await read(args);
				const receipt = await increment(args);
				const after = await read(args);
				let missing = false;
				try { await increment({ thing: "missing" }); } catch { missing = true; }
				return { before, receipt, after, missing };
			`),
				{ before: { count: 0 }, receipt: { incremented: true }, after: { count: 1 }, missing: true },
			);
			await admin.root(async (call) => {
				const workspace = await call.get(Workspace, { workspace: harness.workspace });
				await workspace.setRole!(
					{ party: { kind: "agent", session: sessionOf(harness.workspace) }, role: "viewer" },
					call,
				);
			}, ctx);
			assert.deepEqual(
				await run(`${tools}
				let denied = false;
				try { await increment(args); } catch { denied = true; }
				return { denied, state: await read(args) };
			`),
				{ denied: true, state: { count: 1 } },
			);
		} finally {
			await harness.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
