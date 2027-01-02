// Session agents work with folder theme Things through Code Mode tools
// (#474): catalogue colours, make/read/save/activate, export/import round-trip.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	type TestHarness,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";

test(
	"the session's agents read catalogue colours and make, save, activate, export and import themes",
	{ timeout: 90_000 },
	async () => {
		const source = await mkdtemp(join(tmpdir(), "roam-themes-plugin-"));
		await stagePlugin(source, "themes", []);
		const server = await testServer({ plugins: [source, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
		let harness: TestHarness | undefined;
		try {
			harness = await testHarness(server, { plugins: [source, TEST_PLACES], settings: "agent thing" }, context);
			harness.respond([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: [
								'const palette = await tools.rcarmo__themes__catalog__read({ palette: "dracula" });',
								'const { theme } = await tools.rcarmo__themes__theme__make({ name: "Agent theme", base: "dracula" });',
								"const read = await tools.rcarmo__themes__theme__read({ theme });",
								"const saved = await tools.rcarmo__themes__theme__save({ theme, state: { ...read.state, glow: true }, expectedRevision: read.state.revision });",
								"let stale = '';",
								"try { await tools.rcarmo__themes__theme__save({ theme, state: saved, expectedRevision: read.state.revision }); } catch (error) { stale = String(error); }",
								"const active = await tools.rcarmo__themes__theme__set_active({ theme, active: true, expectedRevision: saved.revision, expectedHome: read.home });",
								"const listed = await tools.rcarmo__themes__theme__list({});",
								"const exported = await tools.rcarmo__themes__theme__export({ theme });",
								'const imported = await tools.rcarmo__themes__theme__import({ json: exported.json, name: "Imported copy" });',
								"const reread = await tools.rcarmo__themes__theme__read({ theme: imported.theme });",
								"const names = ALL_TOOLS.map((tool) => tool.name).filter((name) => name.startsWith('rcarmo__themes'));",
								"return { accent: palette.dark.accent, syntax: palette.dark.syntax.keyword, base: read.state.base, glow: saved.glow, stale, active: active.active, listed: listed.themes.map((t) => [t.name, t.active, t.may]), exportedName: exported.name, importedName: imported.name, dropped: imported.dropped, importedGlow: reread.state.glow, importedActive: reread.state.active, names };",
							].join("\n"),
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("Done.")]),
			]);
			assert.equal((await harness.ask("Make a theme.", context)).status, "done");
			const text = harness.results()[0]!.text;
			const answer = JSON.parse(text.slice(text.indexOf("{")));
			assert.match(answer.accent, /^#[0-9a-f]{6}$/);
			assert.match(answer.syntax, /^#[0-9a-f]{6}$/);
			assert.equal(answer.base, "dracula");
			assert.equal(answer.glow, true);
			assert.match(answer.stale, /changed/);
			assert.equal(answer.active, true);
			assert.deepEqual(answer.listed, [["Agent theme", true, ["catalog", "configure", "read"]]]);
			assert.equal(answer.exportedName, "Agent theme");
			assert.equal(answer.importedName, "Imported copy");
			assert.deepEqual(answer.dropped, []);
			assert.equal(answer.importedGlow, true);
			assert.equal(answer.importedActive, false);
			assert.deepEqual([...answer.names].sort(), [
				"rcarmo__themes__catalog__list",
				"rcarmo__themes__catalog__read",
				"rcarmo__themes__theme__export",
				"rcarmo__themes__theme__import",
				"rcarmo__themes__theme__list",
				"rcarmo__themes__theme__make",
				"rcarmo__themes__theme__read",
				"rcarmo__themes__theme__save",
				"rcarmo__themes__theme__set_active",
			]);
		} finally {
			if (harness) await harness.close(context);
			await server.close(context);
			await rm(source, { recursive: true, force: true });
		}
	},
);
