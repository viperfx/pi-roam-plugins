import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, idOf, Workspace } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { BROWSER_SKIP, openPage, owner, targetPath } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardModels } from "../contract.ts";
import { Showcase } from "./fixtures/showcaseprovider/contract.ts";

const DIRECT = 'section[aria-label="Whitelisted"]';
const ROUTED = 'section[aria-label="Routed"]';
const ROUTE_AVAILABLE = 'section[aria-label="Available for routing"]';
const directSearch = '[aria-label="Search whitelisted models"]';
const routeSearch = '[aria-label="Search route candidates"]';
const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
const has = (selector: string, text: string) => `${q(selector)}?.textContent.includes(${JSON.stringify(text)})`;

test(
	"routed selection stays independent from direct selection and survives live theme and layout changes",
	{ skip: BROWSER_SKIP, timeout: 240_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "steward-routed-settings-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const staged = join(dir, "catalogue");
		await stagePlugin(staged, "steward");
		const fixture = resolve("plugins/steward/test/fixtures/showcaseprovider");
		const page = await openPage(
			{
				plugins: [staged, fixture],
				as: owner,
				viewport: { width: 1100, height: 900, phone: false },
				ownServer: "exercises routed and direct selection",
			},
			context,
		);
		t.after(() => page.close(context));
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
			await ref.setWhitelist!(
				{
					whitelist: [
						{ model: "atlas-mini" as never, modelName: "Atlas Mini" },
						{ model: "atlas" as never, modelName: "Atlas" },
						{ model: "atlas-retired" as never, modelName: "Atlas Retired" },
					],
				},
				ctx,
			);
			return made.thing;
		}, context);
		const path = targetPath([pi], { kind: "thing", thing: steward, workspace: pi }, { kind: "settings" });
		await page.open(path);
		// A legacy configuration inherits the direct whitelist, even while Auto is off.
		await browser.wait(`${has(ROUTED, "Atlas Mini")} && ${has(ROUTE_AVAILABLE, "Atlas Nano")}`);
		await browser.wait(
			`${has(ROUTED, "Atlas Retired")} && ${has('[data-model-order-id="atlas-retired"]', "Unavailable")}`,
		);
		await browser.type(directSearch, "Mini");
		await browser.type(routeSearch, "Nano");
		await browser.wait(`${q(routeSearch)}.value === 'Nano' && ${has(ROUTE_AVAILABLE, "Atlas Nano")}`);
		// Theme and width switches preserve both independent queries and the focused control.
		for (const viewport of [
			{ width: 1100, height: 900, phone: false },
			{ width: 390, height: 844, phone: false },
		]) {
			await browser.size(viewport);
			for (const scheme of ["light", "dark"] as const) {
				await browser.colorScheme(scheme);
				await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
				assert.equal(await browser.evaluate(`document.documentElement.scrollWidth <= innerWidth`), true);
				assert.equal(await browser.evaluate(`${q(directSearch)}.value`), "Mini");
				assert.equal(await browser.evaluate(`${q(routeSearch)}.value`), "Nano");
				assert.equal(await browser.evaluate(`document.activeElement === ${q(routeSearch)}`), true);
			}
		}
		// Select the matching route with the keyboard and transfer it while Auto is off.
		const selectRoute = `${ROUTE_AVAILABLE} [data-transfer-select-toggle="available"]`;
		await browser.evaluate(`${q(selectRoute)}.focus()`);
		await browser.enter();
		const add = '[aria-label="Add selected to routed models"]';
		await browser.wait(`!${q(add)}.disabled`);
		await browser.evaluate(`${q(add)}.focus()`);
		await browser.enter();
		await browser.wait(has(ROUTED, "Atlas Nano"));
		assert.equal(await browser.evaluate(has(DIRECT, "Atlas Nano")), false);
		// A new routed model appends, then the order can be changed by keyboard.
		const nanoHandle = '[data-model-order-handle="atlas-nano"]';
		await browser.wait(`${q(nanoHandle)} && !${q(nanoHandle)}.disabled`);
		assert.equal(
			await browser.evaluate(
				`document.querySelector('[aria-label="Model order, least to most powerful"] > li:last-child')?.getAttribute('data-model-order-id')`,
			),
			"atlas-nano",
		);
		await browser.evaluate(`${q(nanoHandle)}.focus()`);
		for (const type of ["keyDown", "keyUp"]) {
			await browser.call("Input.dispatchKeyEvent", { type, key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
		}
		await browser.wait(
			`document.querySelector('[aria-label="Model order, least to most powerful"] > li:first-child')?.getAttribute('data-model-order-id') === 'atlas-nano'`,
		);
		// Remove a direct model without changing the now-explicit routed selection.
		await browser.click(`${DIRECT} [data-transfer-select-toggle="allowed"]`);
		await browser.click('[aria-label="Remove selected from whitelist"]');
		await browser.wait(`!${has(DIRECT, "Atlas Mini")}`);
		assert.equal(await browser.evaluate(has(ROUTED, "Atlas Mini")), true);
		assert.equal(await browser.evaluate(has(ROUTED, "Atlas Nano")), true);
		// Removing the complete routed pool is explicit, not a request to re-inherit.
		await browser.click(`${ROUTED} [data-transfer-select-toggle="allowed"]`);
		await browser.click('[aria-label="Remove selected from routed models"]');
		await browser.wait(has(ROUTED, "No routed models. Auto is unavailable."));
		await browser.reload();
		await browser.wait(has(ROUTED, "No routed models. Auto is unavailable."));
		assert.equal(await browser.evaluate(has(DIRECT, "Atlas")), true);
	},
);
