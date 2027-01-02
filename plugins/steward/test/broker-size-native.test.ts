import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { owner, TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { openNativeBroker } from "../broker.server.ts";
import { jsonBytes, MAX_CONTEXT_BYTES } from "../proxy.ts";
import { Fixture } from "./fixtures/customprovider/contract.ts";

test("broker accepts a near-32 MiB UTF-8 transcript and rejects oversized input before provisioning", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-size-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/customprovider");
	server = await testServer({ plugins: [staged, fixture, TEST_MODEL_PROVIDER] }, context);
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
			const hooks = {
				host: server!.host,
				verify: async () => {
					checks++;
				},
			};
			const makeContext = (n: number) => ({ messages: [{ role: "user", content: "é".repeat(n), timestamp: 1 }] });
			const oversized = makeContext(MAX_CONTEXT_BYTES / 2);
			assert.ok(jsonBytes(oversized) > MAX_CONTEXT_BYTES);
			await assert.rejects(
				openNativeBroker(
					{ home, person: by.person, provider, model: "custom-model" as never, context: oversized },
					ctx,
					hooks,
				),
				/too large/,
			);
			assert.equal(checks, 0);
			const accepted = makeContext((MAX_CONTEXT_BYTES - 2048) / 2);
			assert.ok(jsonBytes(accepted) < MAX_CONTEXT_BYTES);
			const broker = await openNativeBroker(
				{ home, person: by.person, provider, model: "custom-model" as never, context: accepted },
				ctx,
				hooks,
			);
			const result = [];
			for await (const event of broker.events) result.push(event);
			assert.ok(JSON.stringify(result).includes("CUSTOM_NATIVE_API_EXECUTED"));
		},
		withAbortSignal(AbortSignal.timeout(90000), context),
	);
});
