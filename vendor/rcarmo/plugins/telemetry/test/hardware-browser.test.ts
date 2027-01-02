import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, type ViewId } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	DESKTOP,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	targetPath,
	testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";

it(
	"runs Hardware in a real Coding session and restarts its rate baseline when the page is hidden",
	{ skip: BROWSER_SKIP },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "telemetry-hardware-browser-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const telemetry = await stagePlugin(root, "telemetry");
		const usage = await stagePlugin(root, "usage");
		const page = await openPage({ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP }, context);
		try {
			const { server, browser } = page;
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), context);
			const harness = await testHarness(server, { plugins: [telemetry, usage], settings: "agent thing" }, context);
			try {
				await page.open(
					targetPath(
						[pi, harness.workspace],
						{ kind: "workspace", workspace: harness.workspace },
						{ kind: "app", app: "pi.coding.app" as ViewId },
						["~side", "rcarmo.telemetry.pane"],
					),
				);
				const pane = `document.querySelector('[data-telemetry-hardware="ready"]')`;
				const cpu = `${pane}?.querySelector('[data-telemetry-meter="CPU"]')`;
				const measured = `${cpu}?.querySelector('meter')`;
				await browser.wait(`${measured}?.checkVisibility()`);
				const chart = `${cpu}?.querySelector('svg path')`;
				const light = await browser.evaluate<string>(`getComputedStyle(${chart}).stroke`);
				await browser.colorScheme("dark");
				await browser.wait(
					`${measured}?.checkVisibility() && getComputedStyle(${chart}).stroke !== ${JSON.stringify(light)}`,
				);
				await browser.size(PHONE);
				await browser.wait(`${measured}?.checkVisibility() && innerWidth === ${PHONE.width}`);
				assert.equal(await browser.evaluate(`${pane}.scrollWidth <= ${pane}.clientWidth + 1`), true);

				// Use the browser event, without changing route or destroying the page.
				await browser.evaluate(
					`Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange'));`,
				);
				await browser.wait(`!${pane}`);
				await browser.evaluate(
					`delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'));`,
				);
				await browser.wait(`${cpu}?.textContent.includes('Measuring') && !${measured}`);
				await browser.wait(`${measured}?.checkVisibility()`);
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(server.errors, []);
			} finally {
				await harness.close(context);
			}
		} finally {
			await page.close(context);
		}
	},
);
