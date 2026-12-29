import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { BACKGROUND_CONTEXT as ctx, type ViewId } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	type Browser,
	DESKTOP,
	ids,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	targetPath,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { stagePowertoys } from "./stage.ts";

const select = (css: string) => `document.querySelector(${JSON.stringify(css)})`;
const part = "side:rcarmo.powertoys.timing";
const tab = `[data-pane-tab="${part}"]`;
const chip = `[data-coding-chip="${part}"] [role="tab"]`;
const add = '[data-coding-add-item="rcarmo.powertoys.timing"]';
const plan = '[data-coding-add-item="rcarmo.plan.pane"]';
const command = '[data-command-row="Open timing pane"]';
const search = "[data-command-menu] input";
const palettes = {
	light: ["rgb(220, 157, 38)", "rgb(54, 131, 170)", "rgb(69, 163, 174)"],
	dark: ["rgb(241, 190, 88)", "rgb(77, 154, 191)", "rgb(131, 204, 210)"],
};

async function openCommands(browser: Browser) {
	for (const type of ["keyDown", "keyUp"]) {
		await browser.call("Input.dispatchKeyEvent", { type, key: "k", code: "KeyK", modifiers: 2 });
	}
}

async function checkIcon(browser: Browser, row: string, scheme: keyof typeof palettes | "forced") {
	const icon = await browser.evaluate<{
		decorative: boolean;
		axis: string;
		color: string;
		bars: string[];
		width: number;
		height: number;
	}>(`(() => {
		const svg = ${select(`${row} svg`)};
		const { width, height } = svg.getBoundingClientRect();
		return {
			decorative: svg.getAttribute('aria-hidden') === 'true' && svg.getAttribute('focusable') === 'false',
			axis: getComputedStyle(svg.querySelector('path')).stroke,
			color: getComputedStyle(svg).color,
			bars: Array.from(svg.querySelectorAll('rect'), rect => getComputedStyle(rect).fill),
			width, height,
		};
	})()`);
	assert.ok(icon.decorative);
	assert.ok(icon.width >= 14 && icon.height >= 14, `${row} rendered at ${icon.width} × ${icon.height}px`);
	assert.equal(icon.axis, icon.color, "axis follows the row foreground");
	if (scheme === "forced") {
		assert.deepEqual(icon.bars, [icon.axis, icon.axis, icon.axis]);
	} else {
		assert.deepEqual(icon.bars, palettes[scheme]);
		assert.ok(!icon.bars.includes(icon.axis));
	}
}

it(
	"renders the Timing pane choice and command in Pi Mosaic & Wire colours across live theme changes",
	{ skip: BROWSER_SKIP, timeout: 90000 },
	async (test) => {
		const root = await mkdtemp(join(tmpdir(), "powertoys-timing-icon-"));
		test.after(() => rm(root, { recursive: true, force: true }));
		await stagePowertoys(root);
		await stagePlugin(root, "plan", [
			"@codemirror",
			"@lezer",
			"@replit",
			"@marijn",
			"crelt",
			"style-mod",
			"w3c-keyname",
		]);
		const page = await openPage(
			{ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP, colorScheme: "light" },
			ctx,
		);
		try {
			const { server, browser, as } = page;
			const admin = await server.client(as, ctx);
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const provider = await testModelProvider(server, { workspace: pi, by: as, script: [] }, ctx);
			const { workspace } = await server.host.root(
				async (call) =>
					makeWorkspace(
						await call.get(Things, {}),
						SessionWorkspace,
						{
							workspace: pi,
							name: "Timing icon",
							by: { kind: "person", person: as.person },
							input: { model: { provider, model: ids.model("faux-1"), thinking: "off" }, location: null },
						},
						call,
					),
				ctx,
			);
			const chooseTheme = async (value: "system" | "dark") => {
				await admin.root(async (call) => {
					const pref = await call.get(MyPreferences, { key: "pi.chrome.theme" });
					await pref.set({ version: 1, value }, call);
				}, ctx);
				await browser.wait(
					`getComputedStyle(document.documentElement).colorScheme === ${JSON.stringify(value === "dark" ? "dark" : "light dark")}`,
				);
			};
			const address = targetPath(
				[pi, workspace],
				{ kind: "workspace", workspace },
				{ kind: "app", app: "pi.coding.app" as ViewId },
				[],
			);
			for (const viewport of [DESKTOP, PHONE]) {
				await browser.size(viewport);
				await page.open(address);
				await browser.click("[data-coding-add]");
				await browser.settled(add);
				await checkIcon(browser, add, "light");
				assert.ok(await browser.evaluate(`!!${select(`${plan} svg rect`)}`), "beside the Plan icon");
				await chooseTheme("dark"); // System still reports light.
				await checkIcon(browser, add, "dark");
				await browser.escape();
				await openCommands(browser);
				await browser.type(search, "Open timing pane");
				await browser.settled(command);
				await checkIcon(browser, command, "dark");
				await chooseTheme("system");
				await checkIcon(browser, command, "light");
				assert.equal(await browser.evaluate(`${select(search)}?.value`), "Open timing pane");
				assert.ok(await browser.evaluate(`document.activeElement === ${select(search)}`));
				await browser.call("Emulation.setEmulatedMedia", {
					features: [{ name: "forced-colors", value: "active" }],
				});
				await checkIcon(browser, command, "forced");
				await browser.colorScheme("light");
			}
			await browser.enter(); // The focused command opens Timing in the native phone strip.
			await browser.wait(`${select(chip)}?.getAttribute("aria-selected") === "true"`);
			assert.equal(await browser.text(chip), "Timing");
			assert.ok(await browser.evaluate(`!${select(`${chip} svg`)}`), "phone strip tabs use text only");
			await browser.size(DESKTOP);
			await browser.wait(`!!${select(`${tab}[data-active] svg`)}`);
			await checkIcon(browser, tab, "light");
			await browser.click(`[data-pane-tabs]:has(${tab}) [data-coding-add]`);
			await browser.click(plan);
			await browser.wait(`!!${select(`${tab}:not([data-active]) svg`)}`);
			await checkIcon(browser, tab, "light");
			await browser.colorScheme("dark");
			await checkIcon(browser, tab, "dark");
			await browser.click(`${tab} [role="tab"]`);
			await browser.wait(`!!${select(`${tab}[data-active] svg`)}`);
			await checkIcon(browser, tab, "dark");
			assert.deepEqual(browser.errors, []);
		} finally {
			await page.close(ctx);
		}
	},
);
