import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as ctx,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	pathSegments,
	ThingsList,
	type ViewId,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	builtInPlugin,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	targetPath,
	testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { EditorCopilotPreference } from "../contract.ts";

it(
	"edits a real Files tab on a phone and offers Copilot on the selected machine",
	{ skip: BROWSER_SKIP, timeout: 110_000 },
	async (test) => {
		const dir = await mkdtemp(join(tmpdir(), "editor-files-phone-"));
		test.after(() => rm(dir, { recursive: true, force: true }));
		const plugin = await stagePlugin(dir, "editor", [
			"@codemirror",
			"@lezer",
			"@marijn",
			"@replit",
			"crelt",
			"style-mod",
			"w3c-keyname",
			"vscode-jsonrpc",
		]);
		const page = await openPage(
			{ plugins: [dir, TEST_MODEL_PROVIDER, TEST_PLACES], as: owner, viewport: PHONE },
			ctx,
		);
		const { server, browser } = page;
		try {
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const admin = await server.client(page.as, ctx);
			const machine = await admin.root(async (call) => {
				const ref = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
				const list = await ref.list.watch(call);
				try {
					const id = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
					assert.ok(id);
					return id;
				} finally {
					await list.stop();
				}
			}, ctx);
			const optIn = (value: boolean) =>
				admin.root(async (call) => {
					const pref = await call.get(MyPreferences, { key: EditorCopilotPreference.name });
					await pref.set({ version: EditorCopilotPreference.version, value }, call);
				}, ctx);
			const path = join(server.home, "phone.ts");
			await writeFile(path, "demo");
			const harness = await testHarness(
				server,
				{
					plugins: [plugin, TEST_PLACES, builtInPlugin("environments")],
					settings: "agent thing",
					location: { machine, folder: server.home as FolderPath },
				},
				ctx,
			);
			try {
				await optIn(true);
				await page.open(
					targetPath(
						[pi, harness.workspace],
						{ kind: "workspace", workspace: harness.workspace },
						{ kind: "app", app: "pi.coding.app" as ViewId },
						["~side", "pi.files.file", machine, ...pathSegments(path)],
					),
				);
				await browser.wait(`!!document.querySelector('[data-files-viewers]')`);
				if (!(await browser.evaluate(`!!document.querySelector('[data-files-shown="rcarmo.editor.edit"]')`))) {
					await browser.click("[data-files-viewers]");
					await browser.wait(`!!document.querySelector('[data-files-viewer="rcarmo.editor.edit"]')`);
					await browser.click('[data-files-viewer="rcarmo.editor.edit"]');
				}
				await browser.wait(`!!document.querySelector('[data-editor-status]')`);
				assert.equal(
					await browser.evaluate(`document.querySelector('[data-editor-status]').dataset.editorStatus`),
					"clean",
				);
				await browser.wait(`!!document.querySelector('[data-coding-view] [data-editor-copilot]')`);
				// No real process or authentication: turn off suggestions before typing.
				await optIn(false);
				await browser.wait(`!document.querySelector('[data-editor-copilot]')`);
				await browser.evaluate(
					`document.querySelector('[data-editor-cm]').shadowRoot.querySelector('.cm-content').focus()`,
				);
				await browser.call("Input.insertText", { text: "!" });
				await browser.wait(`!!document.querySelector('[data-editor-status="dirty"]')`);
				await browser.click("[data-editor-save] button");
				await browser.wait(`!!document.querySelector('[data-editor-status="clean"]')`);
				assert.equal(await readFile(path, "utf8"), "!demo");
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(server.errors, []);
			} finally {
				await harness.close(ctx);
			}
		} finally {
			await page.close(ctx);
		}
	},
);
