import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type ViewId } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	targetPath,
	testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { ComposerResizePreference, VoiceDictationPreference } from "../contract.ts";
import { stagePowertoys } from "./stage.ts";

it(
	"allocates phone composer slots in a native session from the production PowerToys bundle",
	{ skip: BROWSER_SKIP, timeout: 90000 },
	async (test) => {
		const root = await mkdtemp(join(tmpdir(), "powertoys-voice-session-"));
		test.after(() => rm(root, { recursive: true, force: true }));
		const plugin = await stagePowertoys(root);
		const sibling = join(root, "plugins", "siblings");
		await mkdir(sibling);
		await writeFile(
			join(sibling, "plugin.json"),
			JSON.stringify({
				name: "acme.siblings",
				version: "0.0.1",
				title: "Sibling controls",
				description: "Provide two synthetic composer controls.",
				requires: ["pi.transcript"],
				default: "off",
			}),
		);
		await writeFile(
			join(sibling, "web.tsx"),
			`
		import { defineFacet } from "@earendil-works/pi-roam/v1";
		import { composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
		import { IconButton } from "@earendil-works/elanor-react";
		export default defineFacet((_host, self) => {
			for (const label of ["Sibling one", "Sibling two"])
				composerPart(self, {
					part: label, slot: "controls",
					component: () => <IconButton aria-label={label}>{label.at(-1)}</IconButton>,
				});
		});`,
		);
		const page = await openPage({ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: PHONE }, ctx);
		try {
			const { server, browser, as } = page;
			const harness = await testHarness(server, { plugins: [plugin], settings: "agent thing" }, ctx);
			try {
				const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
				const workspace = harness.workspace;
				const client = await server.client(as, ctx);
				try {
					await page.open(
						targetPath(
							[pi, workspace],
							{ kind: "workspace", workspace },
							{ kind: "app", app: "pi.coding.app" as ViewId },
							[],
						),
					);
					const control = (label: string) => `[data-composer-field] [aria-label="${label}"]`;
					const has = (selector: string) => `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
					const more = control("More");
					const mic = '[aria-label="Dictate"]';
					const resize = "[data-powertoys-composer-handle]";
					const toggle = (value: boolean, key = VoiceDictationPreference.name) =>
						client.root(async (call) => {
							const pref = await call.get(MyPreferences, { key });
							try {
								await pref.set({ version: 1, value }, call);
							} finally {
								pref.release();
							}
						}, ctx);
					await browser.wait(`${has(control("Sibling one"))} && ${has(control("Sibling two"))} && ${has(resize)}`);
					assert.equal(await browser.evaluate(`${has(mic)} || ${has(more)}`), false);
					await toggle(true);
					await browser.wait(has(more));
					await browser.click(more);
					await browser.wait(has(mic));
					await toggle(false, ComposerResizePreference.name);
					await browser.wait(`!${has(resize)}`);
					assert.equal(await browser.evaluate(has(mic)), true);
					await toggle(false);
					await browser.wait(`!${has(mic)} && !${has(more)}`);
					assert.equal(
						await browser.evaluate(`${has(control("Sibling one"))} && ${has(control("Sibling two"))}`),
						true,
					);
				} finally {
					await client.close(ctx);
				}
			} finally {
				await harness.close(ctx);
			}
		} finally {
			await page.close(ctx);
		}
	},
);
