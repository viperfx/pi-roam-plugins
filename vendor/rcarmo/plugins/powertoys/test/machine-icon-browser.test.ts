import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, idOf, type ViewId, Workspace } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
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

it(
	"uses Hydra’s registered icon in the bundled session composer with the saved preference",
	// The PowerToys CI shard already requires Chrome for component tests. Require the full
	// composer here too, without opting every other browser suite into a local server run.
	{
		skip: process.env.CI === "true" && process.env.PI_ROAM_BROWSER_TESTS !== "0" ? false : BROWSER_SKIP,
		timeout: 90000,
	},
	async (test) => {
		const root = await mkdtemp(join(tmpdir(), "powertoys-machine-icon-"));
		const previous = process.env.PI_HYDRA_DIR;
		const home = join(root, "diagnostics");
		process.env.PI_HYDRA_DIR = home;
		test.after(async () => {
			if (previous === undefined) delete process.env.PI_HYDRA_DIR;
			else process.env.PI_HYDRA_DIR = previous;
			await rm(root, { recursive: true, force: true });
		});
		await mkdir(home, { mode: 0o700 });
		await stagePowertoys(root);
		const hydra = await stagePlugin(root, "hydra");
		// Use a local test folder for placement. Keep Hydra's actual machine contract, server and web
		// registration, without pairing, starting a remote worker or contacting a Hydra parent.
		await writeFile(
			join(hydra, "connector.ts"),
			`
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/server";
export const connector = () => ({
 kind: "rcarmo.hydra.machine",
 async connect() {
  const home = process.env.PI_HYDRA_DIR;
  return {
   host: {
    env: new NodeExecutionEnv({ cwd: home }), home, platform: "posix", hidden: [], uploads: home + "/uploads",
    fetch: async () => { throw Error("No network"); },
   },
   close() {},
  };
 },
});`,
		);
		await writeFile(
			join(hydra, "worker.ts"),
			`
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Hydra } from "./contract.ts";
export default defineFacet((_host, self) => thingHarness(self, Hydra));`,
		);
		const page = await openPage(
			{ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP, colorScheme: "light" },
			ctx,
		);
		try {
			const { server, browser, as } = page;
			const admin = await server.client(as, ctx);
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const provider = await testModelProvider(server, { workspace: pi, by: as, script: [] }, ctx);
			const kind = ids.kind("rcarmo.hydra.machine");
			const machine = await admin.root(async (c) => {
				const pref = await c.get(MyPreferences, { key: "rcarmo.powertoys.hydra-location-icon" });
				await pref.set({ version: 1, value: true }, c);
				const { thing } = await (await c.get(Workspace, { workspace: pi })).makeThing!(
					{ kind, name: "Builder", input: {} },
					c,
				);
				return idOf(Machine, { thing, kind, implements: Machine.name });
			}, ctx);
			assert.ok(machine);
			const { workspace } = await server.host.root(
				async (call) =>
					makeWorkspace(
						await call.get(Things, {}),
						SessionWorkspace,
						{
							workspace: pi,
							name: "Machine icon",
							by: { kind: "person", person: as.person },
							input: {
								model: { provider, model: ids.model("faux-1"), thinking: "off" },
								location: {
									kind: "folder",
									location: { machine, folder: ids.folder(home) },
								},
							},
						},
						call,
					),
				ctx,
			);
			await page.open(
				targetPath(
					[pi, workspace],
					{ kind: "workspace", workspace },
					{ kind: "app", app: "pi.coding.app" as ViewId },
					[],
				),
			);
			const button = "[data-composer-footer] button[data-sessions-location]";
			const svg = `document.querySelector('${button} [data-hydra-icon]')`;
			for (const viewport of [DESKTOP, PHONE]) {
				await browser.size(viewport);
				await browser.settled(button);
				await browser.wait(`!!${svg}`);
				for (const scheme of ["dark", "light"] as const) {
					await browser.colorScheme(scheme);
					await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
					const metrics = await browser.evaluate<{
						width: number;
						height: number;
						buttonWidth: number;
						dx: number;
						dy: number;
						native: string;
						hidden: string;
						label: string;
						tiles: number;
					}>(`(() => {
						const icon = ${svg};
						const button = icon.closest("button");
						const size = icon.getBoundingClientRect();
						const rect = button.getBoundingClientRect();
						return {
							width: size.width, height: size.height, buttonWidth: rect.width,
							dx: size.x + size.width / 2 - rect.x - rect.width / 2,
							dy: size.y + size.height / 2 - rect.y - rect.height / 2,
							native: getComputedStyle(button.querySelector(":scope > svg")).display,
							tiles: icon.querySelectorAll("rect").length,
							hidden: icon.getAttribute("aria-hidden"), label: button.getAttribute("aria-label"),
						};
					})()`);
					assert.ok(metrics.width > 0 && metrics.width <= metrics.buttonWidth);
					assert.equal(metrics.width, metrics.height);
					assert.ok(Math.abs(metrics.dx) < 1 && Math.abs(metrics.dy) < 1);
					assert.equal(metrics.native, "none");
					assert.ok(metrics.tiles > 1, "renders Hydra’s mosaic, not a path override");
					assert.equal(metrics.hidden, "true");
					assert.equal(metrics.label, "Where it works");
				}
				await browser.call("Emulation.setEmulatedMedia", {
					features: [{ name: "forced-colors", value: "active" }],
				});
				await browser.wait(`matchMedia('(forced-colors: active)').matches`);
				assert.equal(await browser.evaluate(`${svg}.getBoundingClientRect().width`), 0);
				assert.ok(
					await browser.evaluate(`document.querySelector('${button} > svg').getBoundingClientRect().width > 0`),
				);
				await browser.call("Emulation.setEmulatedMedia", { features: [] });
				await browser.wait(`${svg}.getBoundingClientRect().width > 0`);
			}
			assert.deepEqual(browser.errors, []);
		} finally {
			await page.close(ctx);
		}
	},
);
