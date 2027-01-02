import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, until, Workspace } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardModels } from "../contract.ts";

// Stage the old stored document schema. Leave the UI/wire unchanged to keep the
// fixture focused on apply and persistence rather than compatibility of clients.
async function stageV2(root: string) {
	const dir = await stagePlugin(root, "steward");
	const contract = join(dir, "contract.ts");
	const text = await readFile(contract, "utf8");
	const current = /^export const StewardConfig = obj\(\{[\s\S]+?^}\);/m.exec(text)?.[0];
	assert.ok(current);
	const legacy = current.replace(
		/^\s*routedModels: opt\(arr\(WhitelistItem, \{ max: MAX_MODEL_ALLOWLIST_ITEMS \}\)\),\n/m,
		"\n",
	);
	assert.notEqual(legacy, current);
	await writeFile(contract, `${text}\n${legacy.replace("StewardConfig =", "StewardConfigV2 =")}\n`);
	const path = join(dir, "server.ts");
	const server = await readFile(path, "utf8");
	const changed = server
		.replace("StewardConfig as StewardConfigSchema,", "StewardConfigV2 as StewardConfigSchema,")
		.replace("version: 3,\n\tschema: StoredConfig,", "version: 2,\n\tschema: StoredConfig,");
	assert.match(changed, /StewardConfigV2 as StewardConfigSchema,/);
	assert.match(changed, /version: 2,\n\tschema: StoredConfig,/);
	await writeFile(path, changed);
}

test(
	"live apply keeps v2 settings and delegation when the stored schema gains a routed list",
	{ timeout: 120_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "steward-upgrade-"));
		let server: Awaited<ReturnType<typeof testServer>> | undefined;
		t.after(async () => {
			try {
				await server?.close(context);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		});
		await stageV2(dir);
		server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER] }, context);
		const as = await owner(server, context);
		const admin = await server.client(as, context);
		const workspace = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const upstream = await testModelProvider(server, { workspace, by: as, script: ["Migration fixture"] }, context);
		const model = ids.model("faux-1");
		const { thing, expected } = await admin.root(async (ctx) => {
			const at = await ctx.get(Workspace, { workspace });
			const made = await at.makeThing!({ kind: StewardModels.name, name: "Migration fixture", input: {} }, ctx);
			const thing = idOf(ModelProvider, {
				thing: made.thing,
				kind: StewardModels.name,
				implements: ModelProvider.name,
			});
			assert.ok(thing);
			const ref = await ctx.get(StewardModels.contract, { workspace, thing });
			await ref.setUpstream!({ upstream }, ctx);
			await ref.setWhitelist!({ whitelist: [{ model, modelName: "Faux" }] }, ctx);
			const expected = await ref.setRouter!(
				{ routerEnabled: true, order: [model], routerModel: "", fallbackModel: model },
				ctx,
			);
			return { thing, expected };
		}, context);
		const ref = await admin.get(StewardModels.contract, { workspace, thing }, context);
		await until(ref.models, ({ rows }) => rows[0]?.model === "auto", within("v2 approved models", context));
		await stagePlugin(dir, "steward");
		const apply = await server.apply(context);
		assert.ok(!apply.stopped);
		for (const step of apply.steps) {
			for (const host of step.hosts) {
				assert.equal(host.kind, "reloaded");
				assert.deepEqual(host.report.failed, []);
			}
		}
		const held = await admin.get(StewardModels.contract, { workspace, thing }, context);
		assert.deepEqual(
			await until(
				held.config!,
				({ revision }) => revision === expected.revision,
				within("migrated settings", context),
			),
			expected,
		);
		const models = await until(
			held.models,
			({ rows }) => rows[0]?.model === "auto",
			within("approval survives migration", context),
		);
		assert.deepEqual(
			models.rows.map(({ model }) => model),
			["auto", model],
		);
		const updated = await held.setRoutedModels!({ routedModels: [], expectedRevision: expected.revision }, context);
		assert.deepEqual(updated.routedModels, []);
		await until(
			held.models,
			({ rows }) => rows.length === 1 && rows[0]?.model === model,
			within("explicit empty pool", context),
		);
		assert.deepEqual(server.errors, []);
	},
);
