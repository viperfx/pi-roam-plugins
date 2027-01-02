import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { BROWSER_SKIP, DESKTOP, openPage, PHONE, person, targetPath } from "@earendil-works/pi-roam/v1/testing";
import { ArchiveKind, ArchiveView } from "../contract.ts";
import { stageCrm } from "./crm-fixture.ts";

test(
	"CRM Browse view lists contacts and opens a record read-only",
	{ skip: BROWSER_SKIP, timeout: 180_000 },
	async () => {
		const source = await stageCrm();
		try {
			const page = await openPage(
				{
					plugins: [source],
					as: async (server, ctx) => {
						const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), ctx);
						return person(server, { name: "CRM navigator reader", in: [pi], role: "viewer" }, ctx);
					},
					viewport: DESKTOP,
				},
				context,
			);
			try {
				const { server, browser } = page;
				const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
				const archive = await server.host.root(async (ctx) => {
					const ws = await ctx.get(Workspace, { workspace: pi });
					const thing = (await ws.makeThing!({ kind: ArchiveKind.name, name: "Fixture archive", input: {} }, ctx))
						.thing;
					const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing });
					await ref.putContact!(
						{
							name: "Taylor Example",
							email: "taylor@example.test",
							org: "Example Org",
							role: "Sample reviewer",
						},
						ctx,
					);
					await ref.putPipeline!({ kind: "job", title: "Example role", org: "Example Org" }, ctx);
					return thing;
				}, context);

				await page.open(
					targetPath([pi], { kind: "thing", thing: archive, workspace: pi }, { kind: "view", view: ArchiveView }),
				);
				await browser.wait(
					`document.querySelector('[data-crm-navigator-rows]')?.textContent.includes('Taylor Example')`,
				);
				assert.equal(
					await browser.evaluate(
						`document.body.innerText.includes('1 contacts') && document.body.innerText.includes('Read-only')`,
					),
					true,
				);
				await browser.evaluate(
					`Array.from(document.querySelectorAll('[data-crm-navigator-row] button')).find(b => b.textContent.includes('Open')).click()`,
				);
				await browser.wait(
					`document.querySelector('[data-crm-record]')?.textContent.includes('taylor@example.test')`,
				);
				for (const viewport of [DESKTOP, PHONE]) {
					await browser.size(viewport);
					assert.equal(await browser.evaluate(`document.documentElement.scrollWidth <= innerWidth`), true);
				}
				assert.deepEqual(await browser.leave(), []);
				assert.deepEqual(browser.errors, []);
				assert.deepEqual(server.errors, []);
			} finally {
				await page.close(context);
			}
		} finally {
			await rm(source, { recursive: true, force: true });
		}
	},
);
