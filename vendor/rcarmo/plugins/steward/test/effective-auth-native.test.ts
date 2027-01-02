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
import { Fixture } from "./fixtures/rotatingprovider/contract.ts";

test("real broker observes the exact rotating credential passed to a non-fetch adapter", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "steward-effective-auth-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		await server?.close(context);
		await rm(dir, { recursive: true, force: true });
	});
	const staged = join(dir, "catalogue");
	await stagePlugin(staged, "steward");
	const fixture = resolve("plugins/steward/test/fixtures/rotatingprovider");
	server = await testServer({ plugins: [staged, fixture, TEST_MODEL_PROVIDER] }, context);
	const by = await owner(server, context);
	await server.host.root(
		async (ctx) => {
			const things = await ctx.get(Things, {});
			const home = await things.pi({}, ctx);
			const { thing: provider } = await makeThing(
				things,
				Fixture,
				{ workspace: home, name: "Rotating fixture", input: {}, by: { kind: "person", person: by.person } },
				ctx,
			);
			const used: string[] = [];
			for (let i = 0; i < 2; i++) {
				const secrets: string[] = [];
				const broker = await openNativeBroker(
					{
						home,
						person: by.person,
						provider,
						model: "custom-model" as never,
						context: { messages: [{ role: "user", content: "SYNTHETIC_ECHO_SECRET", timestamp: 1 }] },
						options: {
							apiKey: "SYNTHETIC_BAD_OVERRIDE",
							headers: { authorization: "SYNTHETIC_BAD_OVERRIDE" },
							env: { BAD: "SYNTHETIC_BAD_OVERRIDE" },
						},
					},
					ctx,
					{ host: server!.host, verify: async () => {}, onSecrets: (values) => secrets.push(...values) },
				);
				const events = [];
				for await (const event of broker.events) events.push(event);
				const text = JSON.stringify(events);
				const credential = text.match(/SYNTHETIC_ROTATING_KEY_\d+/)?.[0];
				assert.ok(credential);
				assert.ok(text.includes("CUSTOM_NATIVE_API_EXECUTED"));
				assert.ok(secrets.includes(credential), "the same adapter credential must be observed before projection");
				const n = credential.slice("SYNTHETIC_ROTATING_KEY_".length);
				for (const expected of [
					`https://SYNTHETIC_ENDPOINT_${n}.invalid`,
					`SYNTHETIC_HEADER_${n}`,
					`SYNTHETIC_ENV_${n}`,
					`SYNTHETIC_OVERRIDE_${n}`,
					`  SYNTHETIC_TRIM_${n}  `,
					`SYNTHETIC_TRIM_${n}`,
					"synthetic-model-header",
					"  SYNTHETIC_MODEL_HEADER_PAD  ",
					"SYNTHETIC_MODEL_HEADER_PAD",
				])
					assert.ok(secrets.includes(expected), `missing ${expected}`);
				used.push(credential);
			}
			assert.notEqual(used[0], used[1]);
		},
		withAbortSignal(AbortSignal.timeout(60000), context),
	);
});
