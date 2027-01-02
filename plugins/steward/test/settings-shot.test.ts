import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, Workspace } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { BROWSER_SKIP, openPage, owner, targetPath } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardModels } from "../contract.ts";
import { MODELS, Showcase } from "./fixtures/showcaseprovider/contract.ts";

// The catalogue's Steward screenshots come from this case. To regenerate them:
// See .pi/skills/plugin-docs/references/catalogue-screenshots.md for the capture and review commands.
// The page is tall enough to show every section without scrolling; the shot stops below the last routing decision.
// It is captured at 2x, which the site shows at half size and swaps for the dark file in a dark scheme.
const VIEWPORT = { width: 960, height: 3000, phone: false };
const WHITELISTED = ["atlas-mini", "atlas", "atlas-code", "atlas-pro"];
const ROUTED = ["atlas-mini", "atlas", "atlas-research"];
const PAINTED = "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))";
const SETTLED = `(async () => {
	await document.fonts.ready;
	await ${PAINTED};
	// The media query changes before row backgrounds and borders finish transitioning.
	const finite = document.getAnimations().filter((animation) =>
		animation.playState === "running" && Number.isFinite(animation.effect?.getComputedTiming().endTime),
	);
	await Promise.allSettled(finite.map((animation) => animation.finished));
	await ${PAINTED};
})()`;

test(
	"Steward Settings render the upstream, whitelist, Auto routing and model order in both schemes",
	{ skip: BROWSER_SKIP, timeout: 240_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "steward-settings-shot-"));
		let page: Awaited<ReturnType<typeof openPage>> | undefined;
		t.after(async () => {
			try {
				await page?.close(context);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		});
		const staged = join(dir, "catalogue");
		await stagePlugin(staged, "steward");
		const fixture = resolve("plugins/steward/test/fixtures/showcaseprovider");
		page = await openPage(
			{ plugins: [staged, fixture], as: owner, viewport: VIEWPORT, ownServer: "makes a provider and a Steward" },
			context,
		);
		const { server, browser, as } = page;
		const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const upstream = await server.host.root(
			async (ctx) =>
				(
					await makeThing(
						await ctx.get(Things, {}),
						Showcase,
						{ workspace: pi, name: "Work account", input: {}, by: { kind: "person", person: as.person } },
						ctx,
					)
				).thing,
			context,
		);
		const client = await server.client(as, context);
		const steward = await client.root(async (ctx) => {
			const at = await ctx.get(Workspace, { workspace: pi });
			const made = await at.makeThing!({ kind: StewardModels.name, name: "Team models", input: {} }, ctx);
			const id = idOf(ModelProvider, {
				thing: made.thing,
				kind: StewardModels.name,
				implements: ModelProvider.name,
			});
			assert.ok(id);
			const ref = await ctx.get(StewardModels.contract, { workspace: pi, thing: id });
			await ref.setUpstream!({ upstream }, ctx);
			const direct = await ref.setWhitelist!(
				{
					whitelist: WHITELISTED.map((model) => ({
						model: model as never,
						modelName: MODELS.find((m) => m.id === model)?.name,
					})),
				},
				ctx,
			);
			const pool = await ref.setRoutedModels!(
				{
					routedModels: ROUTED.map((model) => ({
						model: model as never,
						modelName: MODELS.find((m) => m.id === model)?.name,
					})),
					expectedRevision: direct.revision,
				},
				ctx,
			);
			await ref.setRouter!(
				{
					routerEnabled: true,
					order: ROUTED as never,
					routerModel: "atlas-nano",
					fallbackModel: "",
					expectedRevision: pool.revision,
				},
				ctx,
			);
			return made.thing;
		}, context);

		await page.open(targetPath([pi], { kind: "thing", thing: steward, workspace: pi }, { kind: "settings" }));
		// Both transfer lists and the model order are filled once the candidate providers have loaded.
		await browser.wait(
			`['Routed models', 'Atlas Research', 'Atlas Code', 'Atlas Nano (atlas-nano)', 'Most powerful'].every((label) => document.body.innerText.includes(label))`,
		);
		assert.equal(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
		// Everything down to the last routing decision is on screen, so the shot needs no scrolling.
		const bottom = await browser.evaluate<number>(`(() => {
			const label = [...document.querySelectorAll('*')].find((el) => el.children.length === 0 && el.textContent.trim() === 'Last routing decision');
			let row = label;
			while (row && row.parentElement && row.parentElement.getBoundingClientRect().height < 80) row = row.parentElement;
			return Math.ceil(row.getBoundingClientRect().bottom);
		})()`);
		assert.ok(bottom > 0 && bottom < VIEWPORT.height - 40, `last decision row at ${bottom}`);

		const directory = process.env.PI_ROAM_SHOTS;
		// The catalogue site shows a paired light and dark capture at half its pixel size.
		await browser.call("Emulation.setDeviceMetricsOverride", {
			width: VIEWPORT.width,
			height: VIEWPORT.height,
			deviceScaleFactor: 2,
			mobile: false,
		});
		for (const scheme of ["light", "dark"] as const) {
			await browser.colorScheme(scheme);
			await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
			await browser.evaluate(SETTLED);
			if (!directory) continue;
			const shot = (await browser.call("Page.captureScreenshot", {
				format: "png",
				clip: { x: 0, y: 0, width: VIEWPORT.width, height: bottom + 24, scale: 1 },
			})) as { data: string };
			await mkdir(directory, { recursive: true });
			await writeFile(
				join(directory, scheme === "dark" ? "steward-settings-dark.png" : "steward-settings.png"),
				Buffer.from(shot.data, "base64"),
			);
		}
	},
);
