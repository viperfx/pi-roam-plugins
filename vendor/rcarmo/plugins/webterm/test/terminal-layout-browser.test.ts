import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type ViewId } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	DESKTOP,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	targetPath,
	testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { HorizontalTerminalTabsPreference } from "../../powertoys/contract.ts";
import { WebtermService } from "../contract.ts";

const ghostty = ".rcarmo-webterm-terminal";
const canvas = `${ghostty} canvas`;
const layout = "data-powertoys-horizontal-terminal-tabs";
const lookup = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
const isWideList = (selector: string) => `getComputedStyle(${lookup(selector)}).flexDirection.startsWith('row')`;

it(
	"keeps Ghostty input and selection on a live theme and lays out both terminal lists horizontally on request",
	{ skip: BROWSER_SKIP, timeout: 100_000 },
	async (test) => {
		const dir = await mkdtemp(join(tmpdir(), "term-layout-browser-"));
		test.after(() => rm(dir, { recursive: true, force: true }));
		const webterm = await stagePlugin(dir, "webterm", ["ghostty-web", "bidi-js", "re2js"]);
		await stagePlugin(dir, "powertoys", [
			"@earendil-works/pi-images",
			"ipaddr.js",
			"image-size",
			"htmlparser2",
			"domelementtype",
			"domhandler",
			"domutils",
			"dom-serializer",
			"entities",
		]);
		const page = await openPage(
			{ plugins: [dir, TEST_MODEL_PROVIDER, TEST_PLACES], as: owner, viewport: DESKTOP },
			ctx,
		);
		const { browser, server } = page;
		try {
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const harness = await testHarness(server, { plugins: [webterm, TEST_PLACES], settings: "agent thing" }, ctx);
			try {
				const { session } = harness;
				const admin = await server.client(page.as, ctx);
				const address = (part: string, id?: string) =>
					targetPath(
						[pi, harness.workspace],
						{ kind: "workspace", workspace: harness.workspace },
						{ kind: "app", app: "pi.coding.app" as ViewId },
						["~side", part, ...(id ? [id] : [])],
					);
				const opened = await admin.root(async (call) => {
					const service = await call.get(WebtermService, { session });
					const row = await service.openTerminal(
						{ session, name: "First", command: "printf 'Ghostty selection sample\\n'" },
						call,
					);
					await service.openTerminal({ session, name: "Second" }, call);
					return row;
				}, ctx);
				const horizontal = (value: boolean) =>
					admin.root(async (call) => {
						const pref = await call.get(MyPreferences, { key: HorizontalTerminalTabsPreference.name });
						await pref.set({ version: HorizontalTerminalTabsPreference.version, value }, call);
					}, ctx);
				await browser.colorScheme("light");
				await page.open(address("rcarmo.webterm.pane", opened.id));
				await browser.wait(`${lookup('[data-webterm-connection="ready"]')} !== null`);
				await browser.wait(`document.querySelectorAll('[data-webterm-tab]').length === 2`);
				const stage = lookup(ghostty);
				const prefsRoot = "document.documentElement";
				assert.equal(
					await browser.evaluate(`!!${lookup(".rcarmo-webterm-status")}`),
					false,
					"no separate status footer",
				);
				const caretColors = await browser.evaluate<string[]>(
					`[getComputedStyle(${stage}).caretColor,getComputedStyle(${stage}.querySelector('textarea')).caretColor]`,
				);
				assert.deepEqual(caretColors, ["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
				assert.equal(await browser.evaluate(isWideList(".rcarmo-webterm-tabs")), false);
				await browser.evaluate(`window.testTerminal=${stage}`);
				await horizontal(true);
				await browser.wait(`${prefsRoot}.hasAttribute('${layout}') && ${isWideList(".rcarmo-webterm-tabs")}`);
				assert.equal(
					await browser.evaluate(
						`window.testTerminal === ${stage} && ${lookup('[data-webterm-connection="ready"]')}?.contains(${stage})`,
					),
					true,
					"changing the tab layout leaves the live terminal in place",
				);

				const box = await browser.box(canvas);
				for (const [type, dx, buttons] of [
					["mousePressed", 12, 1],
					["mouseMoved", 124, 1],
					["mouseReleased", 124, 0],
				] as const) {
					await browser.call("Input.dispatchMouseEvent", {
						type,
						x: box.x + dx,
						y: box.y + 6,
						button: "left",
						buttons,
						clickCount: 1,
					});
				}
				const hasColor = (r: number, g: number, b: number) =>
					`(() => {const canvas=${lookup(canvas)}; const pixels=canvas.getContext('2d').getImageData(0,0,Math.min(canvas.width,260),Math.min(canvas.height,70)).data; for(let i=0;i<pixels.length;i+=4) if(pixels[i]===${r}&&pixels[i+1]===${g}&&pixels[i+2]===${b}&&pixels[i+3]===255) return true; return false;})()`;
				await browser.evaluate(
					`${prefsRoot}.style.setProperty('--semantic-color-background-fill-selected','#653421')`,
				);
				await browser.wait(hasColor(101, 52, 33));
				await browser.evaluate(`window.testInput=${stage}.querySelector('textarea'); window.testInput.focus()`);
				assert.equal(await browser.evaluate(`document.activeElement === window.testInput`), true);
				await browser.colorScheme("dark");
				await browser.evaluate(
					`${prefsRoot}.style.setProperty('--semantic-color-background-fill-selected','color(srgb 0.12549 0.564706 0.37647)')`,
				);
				await browser.wait(hasColor(32, 144, 96));
				assert.equal(
					await browser.evaluate(
						`window.testTerminal === ${stage} && document.activeElement === window.testInput`,
					),
					true,
				);
				for (const viewport of [DESKTOP, PHONE]) {
					await browser.size(viewport);
					for (const scheme of ["light", "dark"] as const) {
						await browser.colorScheme(scheme);
						await browser.wait(
							`${isWideList(".rcarmo-webterm-tabs")} && matchMedia('(prefers-color-scheme: ${scheme})').matches`,
						);
						assert.ok(
							await browser.evaluate(`(() => {
                          const tabs = ${lookup("[data-webterm-list]")}.getBoundingClientRect();
                          const surface = ${stage}.getBoundingClientRect();
                          return tabs.bottom <= surface.top + 1 && tabs.right <= innerWidth + 1;
                        })()`),
							`Ghostty window strip fits above the terminal in ${scheme} at ${viewport.width}px`,
						);
					}
				}
				await horizontal(false);
				await browser.wait(
					`!${prefsRoot}.hasAttribute('${layout}') && getComputedStyle(${lookup("[data-webterm-switcher]")}).display !== 'none'`,
				);

				await browser.size(DESKTOP);
				await page.open(address("pi.terminals.pane"));
				await browser.wait(`${lookup("[data-terminals-list]")} !== null`);
				await browser.click("[data-terminals-new]");
				await browser.wait("document.querySelectorAll('[data-terminals-item]').length === 1");
				await browser.click("[data-terminals-new]");
				await browser.wait("document.querySelectorAll('[data-terminals-item]').length === 2");
				const nativeList = "[data-terminals-list]";
				const current = await browser.evaluate<string>(
					`document.querySelector('[data-terminals-item][data-current]').getAttribute('data-terminals-item')`,
				);
				await horizontal(true);
				await browser.wait(
					`${prefsRoot}.hasAttribute('${layout}') && ${isWideList(`${nativeList} > [role=tree]`)}`,
				);
				assert.equal(
					await browser.evaluate(
						`document.querySelector('[data-terminals-item][data-current]').getAttribute('data-terminals-item')`,
					),
					current,
				);
				assert.equal(
					await browser.evaluate(`getComputedStyle(${lookup("[data-terminals-splitter]")}).display`),
					"none",
				);
				await horizontal(false);
				await browser.wait(
					`!${prefsRoot}.hasAttribute('${layout}') && getComputedStyle(${lookup("[data-terminals-splitter]")}).display !== 'none'`,
				);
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
