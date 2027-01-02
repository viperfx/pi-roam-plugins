import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { UpgradeProbe } from "./fixtures/probe-contract.ts";

// The test every stored-data change needs (SDK docs/data.md): write the store with the old
// definition, then open it with the new code through a real plugin apply.
test(
	"a stored v1 credentials document migrates on apply and survives its first write",
	{ timeout: 90_000 },
	async (t) => {
		const root = await mkdtemp(join(await realpath(tmpdir()), "turnstile-upgrade-"));
		let server: TestServer | undefined;
		t.after(async () => {
			try {
				await server?.close(context);
			} finally {
				await rm(root, { force: true, recursive: true });
			}
		});
		const plugin = await stagePlugin(root, "turnstile");
		// The shipped plugin is dormant by default; the staged copy starts on so its service
		// contribution (which owns the document) is live, as on a Pi where Turnstile is enabled.
		const manifestPath = join(plugin, "plugin.json");
		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		await writeFile(manifestPath, JSON.stringify({ ...manifest, default: "on" }));
		await writeFile(join(plugin, "server.ts"), 'export { default } from "./test/fixtures/old-server.ts";\n');
		server = await testServer({ plugins: [root] }, context);
		const as = await owner(server, context);
		const client = await server.client(as, context);
		const saved = {
			accounts: [
				{
					person: as.person,
					subject: "legacy-subject",
					label: "owner",
					totp: { revision: "seed-v1", secretToken: "vault-ref", step: 123 },
					keys: [
						{ id: "key-one", name: "Old key", publicKey: "fixture-key", counter: 4, createdAt: 1, lastUsedAt: 2 },
					],
				},
			],
			issued: [{ person: as.person, id: "legacy-session", factor: "key:key-one", at: 10 }],
			paused: true,
			revision: 7,
		};
		await client.root(async (ctx) => {
			const probe = await ctx.get(UpgradeProbe, {});
			assert.equal(await probe.seed({ value: saved }, ctx), true);
			assert.deepEqual(await probe.read({}, ctx), saved);
		}, context);

		// Apply the current code over the old store.
		await stagePlugin(root, "turnstile");
		await writeFile(manifestPath, JSON.stringify({ ...manifest, default: "on" }));
		await writeFile(join(plugin, "server.ts"), 'export { default } from "./test/fixtures/new-server.ts";\n');
		const applied = await server.apply(context);
		const loaded = applied.steps
			.find((step) => step.name === "server")
			?.hosts.find((host) => host.kind === "reloaded");
		assert.ok(loaded?.kind === "reloaded");
		assert.deepEqual(loaded.report.failed, []);

		const migrated = {
			...saved,
			accounts: [{ ...saved.accounts[0], keys: [{ ...saved.accounts[0].keys[0], rpId: null }] }],
		};
		await client.root(async (ctx) => {
			const probe = await ctx.get(UpgradeProbe, {});
			assert.deepEqual(await probe.read({}, ctx), migrated);
			// First write through the real save path: migrated data is committed, nothing is dropped.
			assert.deepEqual(await probe.touch({}, ctx), { ...migrated, paused: false, revision: 8 });
			assert.deepEqual(await probe.read({}, ctx), { ...migrated, paused: false, revision: 8 });
		}, context);

		// A cold start reads the committed v2 document, not the v1 store again.
		server = await server.restart(context);
		const reopened = await server.client(as, context);
		await reopened.root(async (ctx) => {
			const probe = await ctx.get(UpgradeProbe, {});
			assert.deepEqual(await probe.read({}, ctx), { ...migrated, paused: false, revision: 8 });
		}, context);
	},
);
