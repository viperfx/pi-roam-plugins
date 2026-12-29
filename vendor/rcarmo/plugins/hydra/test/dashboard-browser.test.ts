import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type ViewId, Workspace } from "@earendil-works/pi-roam/v1";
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
import { Hydra } from "../contract.ts";
import { slotOf } from "../grants.ts";

it(
	"lays out native Hydra controls and keeps keyboard focus through refresh and scheme changes",
	{
		skip: BROWSER_SKIP,
		timeout: 90_000,
	},
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "hydra-dashboard-browser-"));
		const dir = join(root, "diagnostics");
		const previous = process.env.PI_HYDRA_DIR;
		process.env.PI_HYDRA_DIR = dir;
		t.after(async () => {
			if (previous === undefined) delete process.env.PI_HYDRA_DIR;
			else process.env.PI_HYDRA_DIR = previous;
			await rm(root, { force: true, recursive: true });
		});
		await mkdir(dir, { mode: 0o700 });
		const plugin = await stagePlugin(join(root, "catalog"), "hydra");
		let path = "relay";
		const parent = createServer((s) => s.once("data", () => s.end(`${path}\n`)));
		parent.listen(join(dir, "connect"));
		await once(parent, "listening");
		t.after(() => new Promise<void>((done) => parent.close(() => done())));
		const page = await openPage(
			{ plugins: [join(root, "catalog"), TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP },
			ctx,
		);
		try {
			const { server, browser, as } = page;
			const pi = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
			const harness = await testHarness(server, { plugins: [plugin], settings: "agent thing" }, ctx);
			try {
				const { workspace } = harness;
				const name = "A machine with a long name to check card layout";
				const { thing } = await server.host.root(
					async (c) =>
						(await c.get(Workspace, { workspace })).makeThing!({ kind: Hydra.name, name, input: {} }, c),
					ctx,
					{ principal: as },
				);
				await writeFile(join(dir, slotOf(thing), "peer"), "fixture");
				const pane = targetPath(
					[pi, workspace],
					{ kind: "workspace", workspace },
					{ kind: "app", app: "pi.coding.app" as ViewId },
					["~side", "rcarmo.hydra.pane"],
				);
				const settings = `button[aria-label="Open machine settings for ${name}"]`;
				const refresh = `button[aria-label="Refresh link for ${name}"]`;
				const query = (sel: string) => `document.querySelector(${JSON.stringify(sel)})`;
				const tab = async () => {
					for (const type of ["keyDown", "keyUp"])
						await browser.call("Input.dispatchKeyEvent", {
							type,
							key: "Tab",
							code: "Tab",
							windowsVirtualKeyCode: 9,
						});
				};
				for (const viewport of [DESKTOP, PHONE]) {
					path = "relay";
					await browser.size(viewport);
					await browser.colorScheme("light");
					await page.open(pane);
					await browser.wait(`${query(refresh)}?.closest('li').dataset.hydraStatus === 'relay'`);
					await browser.evaluate(`${query(settings)}.focus()`);
					await tab();
					for (const scheme of ["light", "dark"] as const) {
						await browser.colorScheme(scheme);
						await browser.wait(
							`matchMedia('(prefers-color-scheme: ${scheme})').matches && document.activeElement === ${query(refresh)}`,
						);
						assert.equal(
							await browser.evaluate(`getComputedStyle(${query(refresh)}).outlineStyle !== 'none'`),
							true,
						);
						const [gear, button] = await Promise.all([browser.box(settings), browser.box(refresh)]);
						assert.ok(
							gear.x >= 0 && gear.x + gear.width <= button.x && button.x + button.width <= viewport.width,
						);
					}
					path = "direct";
					await browser.enter();
					await browser.wait(
						`${query(refresh)}?.closest('li').dataset.hydraStatus === 'direct' && document.activeElement === ${query(refresh)}`,
					);
					await browser.evaluate(`${query(settings)}.focus()`);
					await browser.enter();
					await browser.wait(`document.body.textContent.includes('Link status')`);
					assert.equal(
						await browser.evaluate("location.pathname + location.search"),
						targetPath(
							[pi, workspace],
							{ kind: "thing", workspace, thing },
							{ kind: "app", app: "pi.coding.app" as ViewId },
							["~settings"],
						),
					);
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
