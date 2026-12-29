import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ShownThings } from "@earendil-works/pi-roam/v1/harness";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import {
	builtInPlugin,
	ids,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { HydraPaneClose, HydraPanePreference, HydraTimeframePreference } from "../pane-contract.ts";
import { pacePaneRequest } from "../pane-worker.ts";

it("lets an agent read the provisioning skill and open the pane before pairing", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "hydra-pane-tools-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	const plugin = await stagePlugin(root, "hydra");
	const skill = await readFile(join(plugin, "skills/hydra-provision/SKILL.md"), "utf8");
	const topic = await readFile(join(plugin, "docs/hydra-provision.md"), "utf8");
	assert.match(skill, /^---\nname: hydra-provision\ndescription: [^\n]+\n---\n\n/);
	assert.equal(skill.split("\n").slice(5).join("\n"), topic);
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const preferences = (await server.host.registry(Preferences, context)).value;
		assert.equal(preferences.get(HydraPanePreference.name)?.value.default, true);
		assert.equal(preferences.get(HydraTimeframePreference.name)?.value.default, "hour");

		const harness = await testHarness(server, { plugins: [plugin, TEST_PLACES, builtInPlugin("docs")] }, context);
		try {
			await assert.rejects(() =>
				harness.host.root((ctx) => ctx.get(HydraPaneClose, { session: harness.session }), context, {
					principal: { kind: "worker", session: ids.session("another-session") },
				}),
			);
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `return {
								open: await tools.rcarmo__hydra__pane__open({}),
								close: await tools.rcarmo__hydra__pane__close({}),
								skill: (await tools.pi__docs__tools__read({doc:"rcarmo.hydra:hydra-provision"})).text
							};`,
						}),
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("Done."),
			]);
			await harness.host.root(async (ctx) => {
				const { shownPart } = await ctx.get(ShownThings, { session: harness.session });
				const { requested } = await ctx.get(HydraPaneClose, { session: harness.session });
				assert.ok(shownPart && requested);
				const shown = Promise.withResolvers<{ part: string; value: string }>();
				const closed = Promise.withResolvers<{ id: number }>();
				const showing = await shownPart.on(({ value }) => shown.resolve(value), ctx);
				const closing = await requested.on(({ value }) => closed.resolve(value), ctx);
				try {
					assert.equal((await harness.ask("Show and close the Hydra pane", context)).status, "done");
					using _timer = setTimeout(() => {
						shown.reject(new Error("No Hydra pane open event"));
						closed.reject(new Error("No Hydra pane close event"));
					}, 2_000);
					const [open, close] = await Promise.all([shown.promise, closed.promise]);
					assert.deepEqual(open, { part: "rcarmo.hydra.pane", value: "" });
					assert.deepEqual(close, { id: 1 });
				} finally {
					await Promise.all([showing.stop(), closing.stop()]);
				}
			}, context);
			const [result] = harness.results();
			assert.ok(result && !result.isError, result?.text);
			assert.deepEqual(JSON.parse(result.text.slice(result.text.indexOf("{")).trim()), {
				open: { opened: true },
				close: { requested: true },
				skill: topic,
			});
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});

it("paces repeated pane requests per action and worker, including requests already in flight", async () => {
	let time = 0;
	const open = pacePaneRequest(() => time);
	const close = pacePaneRequest(() => time);
	const otherOpen = pacePaneRequest(() => time);
	const running = Promise.withResolvers<void>();
	let opens = 0;
	const first = open(async () => {
		opens++;
		await running.promise;
	});
	assert.equal(
		open(async () => assert.fail("duplicate open")),
		first,
	);
	await close(async () => {});
	await otherOpen(async () => {});
	assert.equal(opens, 1);
	time = 1_000;
	assert.equal(
		open(async () => assert.fail("still in flight")),
		first,
	);
	running.resolve();
	await first;
	await assert.rejects(
		open(async () => assert.fail("in cooldown")),
		/Try again shortly/,
	);
	time += 500;
	await assert.rejects(
		open(async () => {
			throw new Error("fixture refusal");
		}),
		/fixture refusal/,
	);
	await assert.rejects(
		open(async () => assert.fail("retry too soon")),
		/Try again shortly/,
	);
	time += 500;
	await open(async () => {
		opens++;
	});
	assert.equal(opens, 2);
});
