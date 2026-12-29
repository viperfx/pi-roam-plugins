import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type ViewId } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	type Browser,
	DESKTOP,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	targetPath,
	testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";

// Override the staged server facet. The browser never uses gh or the network beyond the local test server.
const serverFixture = `
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { Tracker } from "./contract.ts";
export default defineFacet((host) => {
	const now = Date.now();
	const publicName = "team/example";
	const privateName = "team/private";
	const title = "A long item description that has to wrap or truncate in a narrow tracker pane";
	const row = { name: publicName, active: now, at: now, public: true, partial: false, days: [{ day: now, observed: true, stars: 0, issues: 0, pulls: 0 }], items: [
		{ number: 12, pr: false, title, created: now, updated: now },
		{ number: 13, pr: true, title, created: now, updated: now },
	] };
	host.serve(Tracker, (_params, _principal, _admitted, self) => {
		const state = self.writable({
			settings: { repos: [publicName, privateName], enabled: true, start: 0, end: 0 },
			busy: false, last: now, zone: "UTC", failed: [], rows: [row, { ...row, name: privateName, public: false }],
		});
		return { snapshot: self.derive([state], ([value]) => value), discover: async () => [], configure: async () => false, refresh: async () => false };
	}, { admit: admitOwner });
});
`;
const url = "https://github.com/team/example/issues/12";
const urlSelector = `a[href="${url}"]`;
const selector = 'button[aria-label="Send to Agent: team/example · Issue #12"]';
const issueLink = `document.querySelector(${JSON.stringify(urlSelector)})`;
const trigger = `document.querySelector(${JSON.stringify(selector)})`;
const note = `document.querySelector('textarea[aria-label="Optional note"]')`;
const preview = `document.querySelector('[data-pane-send-preview]')`;
const triggerOpacity = `getComputedStyle(${trigger}).opacity`;

async function move(browser: Browser, x: number, y: number) {
	await browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
}

async function verifyTheme(browser: Browser, scheme: "light" | "dark", viewport: typeof DESKTOP) {
	const { phone: touch, width } = viewport;
	await browser.colorScheme(scheme);
	await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
	assert.equal(
		await browser.evaluate(`(() => {
			const table = ${issueLink}.closest('table');
			const charts = [...table.closest('section').querySelectorAll('input[type="range"]')];
			return charts.length === 3 && charts.every((chart) => chart.getBoundingClientRect().bottom <= table.getBoundingClientRect().top);
		})()`),
		true,
		"All three history charts are above the issue and pull request rows",
	);
	await browser.wait(`!!${trigger} && ${triggerOpacity} === '${touch ? 1 : 0}'`);
	await browser.wait(`Math.abs(${trigger}.getBoundingClientRect().width - ${trigger}.offsetWidth) < 0.1`);
	const [linkBox, triggerBox] = await Promise.all([browser.box(urlSelector), browser.box(selector)]);
	assert.ok(linkBox.x + linkBox.width <= triggerBox.x && triggerBox.x + triggerBox.width <= width);
	const geometry = await browser.evaluate<{ gap: number; inRow: boolean; linked: boolean; private: boolean }>(`(() => {
		const button = ${trigger};
		const row = button.closest('tr');
		return { gap: row.getBoundingClientRect().right - button.getBoundingClientRect().right,
			inRow: row === ${issueLink}.closest('tr'), linked: !!button.closest('a'),
			private: !!document.querySelector('button[aria-label^="Send to Agent: team/private"]') };
	})()`);
	assert.ok(Math.abs(geometry.gap) <= 1, JSON.stringify({ ...geometry, touch, scheme, linkBox, triggerBox }));
	assert.deepEqual({ ...geometry, gap: 0 }, { gap: 0, inRow: true, linked: false, private: false });
	if (touch) {
		const touchPoints = [{ x: triggerBox.x + triggerBox.width / 2, y: triggerBox.y + triggerBox.height / 2 }];
		await browser.call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
		await browser.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	} else {
		await move(browser, linkBox.x + linkBox.width / 2, linkBox.y + linkBox.height / 2);
		await browser.wait(`${triggerOpacity} === '1'`);
		assert.deepEqual(await browser.box(urlSelector), linkBox, "Hover leaves the description in place");
		assert.deepEqual(await browser.box(selector), triggerBox, "Hover leaves the action in place");
		await move(browser, 0, 0);
		await browser.wait(`${triggerOpacity} === '0'`);
		await browser.evaluate(`${issueLink}.focus()`);
		await browser.wait(`${triggerOpacity} === '1'`);
		for (const type of ["keyDown", "keyUp"])
			await browser.call("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
		await browser.wait(`document.activeElement === ${trigger} && ${trigger}.matches(':focus-visible')`);
		assert.ok(
			await browser.evaluate(`getComputedStyle(${trigger}).outlineStyle !== 'none'`),
			"Action has a focus ring",
		);
		await browser.enter();
	}
	await browser.wait(`${preview}?.textContent === ${JSON.stringify(url)} && document.activeElement === ${note}`);
	assert.equal(await browser.evaluate(triggerOpacity), "1", "Open preview keeps its bubble visible");
	await browser.call("Input.insertText", { text: "Preview only" });
	const opposite = scheme === "light" ? "dark" : "light";
	const before = await browser.evaluate(`getComputedStyle(${trigger}).color`);
	await browser.colorScheme(opposite);
	await browser.wait(
		`matchMedia('(prefers-color-scheme: ${opposite})').matches && getComputedStyle(${trigger}).color !== ${JSON.stringify(before)}`,
	);
	assert.equal(
		await browser.evaluate(`(() => {
			const dialog = ${preview}.closest('[role="dialog"]');
			const bounds = dialog.getBoundingClientRect();
			return bounds.left >= -1 && bounds.right <= innerWidth + 1 && bounds.bottom <= innerHeight + 1 &&
				document.activeElement === ${note} && ${note}.value === 'Preview only';
		})()`),
		true,
		"Theme changes preserve focus, text and preview bounds",
	);
	await browser.escape();
	await browser.wait(`!${preview} && document.activeElement === ${trigger}`);
	await browser.evaluate(`${trigger}.blur()`);
}

it(
	"reveals row actions on hover and keyboard focus, or directly on touch, in both colour schemes",
	{ skip: BROWSER_SKIP, timeout: 100_000 },
	async (test) => {
		const root = await mkdtemp(join(tmpdir(), "github-inline-send-browser-"));
		test.after(() => rm(root, { recursive: true, force: true }));
		const plugin = await stagePlugin(root, "github");
		await writeFile(join(plugin, "server.ts"), serverFixture);
		const page = await openPage({ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP }, ctx);
		const { server, browser } = page;
		try {
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const harness = await testHarness(server, { plugins: [plugin], settings: "agent thing" }, ctx);
			try {
				const address = targetPath(
					[pi, harness.workspace],
					{ kind: "workspace", workspace: harness.workspace },
					{ kind: "app", app: "pi.coding.app" as ViewId },
					["~side", "rcarmo.github.pane"],
				);
				for (const viewport of [DESKTOP, { ...PHONE, phone: false }, PHONE]) {
					await browser.size(viewport);
					await browser.colorScheme("light");
					await page.open(address);
					await browser.wait(`!!${trigger} && ${trigger}.getBoundingClientRect().width > 0`);
					await browser.evaluate(`document.fonts.ready.then(() => true)`);
					if (viewport.width === DESKTOP.width) {
						const divider = '[data-pane-divider][data-direction="row"]';
						await browser.wait(`!!document.querySelector('${divider}')`);
						const box = await browser.box(divider);
						await browser.drag(divider, box.x - 180, box.y + box.height / 2);
					}
					const columns = await browser.evaluate<number>(
						`getComputedStyle(${issueLink}).gridTemplateColumns.split(' ').length`,
					);
					assert.equal(
						columns,
						viewport.width === DESKTOP.width ? 2 : 1,
						"Tests both sides of the description layout breakpoint",
					);
					for (const scheme of ["light", "dark"] as const) await verifyTheme(browser, scheme, viewport);
				}
				assert.deepEqual(browser.errors, []);
			} finally {
				await harness.close(ctx);
			}
		} finally {
			await page.close(ctx);
		}
	},
);
