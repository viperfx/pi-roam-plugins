import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, Workspace } from "@earendil-works/pi-roam/v1";
import { Things } from "@earendil-works/pi-roam/v1/server";
import {
	BROWSER_SKIP,
	type Browser,
	DESKTOP,
	openPage,
	PHONE,
	person,
	targetPath,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { ArchiveKind, ContactKind } from "../contract.ts";
import { crmPlugin } from "../plugin.ts";
import { stageCrm } from "./crm-fixture.ts";

const narrow = { width: 320, height: PHONE.height, phone: true };

async function shot(browser: Browser, name: string) {
	if (process.env.PI_ROAM_SHOTS) await browser.screenshot(join(process.env.PI_ROAM_SHOTS, `${name}.png`));
}

test(
	"CRM Settings use native rows, loading and empty states at phone, narrow and desktop sizes",
	{ skip: BROWSER_SKIP, timeout: 180_000 },
	async () => {
		const source = await stageCrm();
		try {
			const page = await openPage(
				{
					plugins: [source],
					as: async (server, ctx) => {
						const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), ctx);
						return person(server, { name: "CRM settings reader", in: [pi], role: "viewer" }, ctx);
					},
					viewport: PHONE,
				},
				context,
			);
			try {
				const { server, browser, as } = page;
				const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
				const fixtures = await server.host.root(async (ctx) => {
					const ws = await ctx.get(Workspace, { workspace: pi });
					const archive = (
						await ws.makeThing!({ kind: ArchiveKind.name, name: "Fixture archive", input: {} }, ctx)
					).thing;
					const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: archive });
					await ref.putContact!(
						{
							name: "Taylor Example",
							email: "taylor@example.test",
							role: "Sample reviewer",
							notes: `<img src=x onerror=alert(1)> ${"x".repeat(3000)}`,
						},
						ctx,
					);
					const contact = (
						await ws.makeThing!(
							{ kind: ContactKind.name, name: "Sample contact", input: { archive, row: 1 } },
							ctx,
						)
					).thing;
					return { archive, contact };
				}, context);

				await page.open(
					targetPath([pi], { kind: "thing", thing: fixtures.archive, workspace: pi }, { kind: "settings" }),
				);
				await browser.wait(`document.body.innerText.includes('Server operators stage files')`);
				assert.equal(
					await browser.evaluate(
						`Array.from(document.querySelectorAll('[data-selectable]')).some(el => el.textContent === ${JSON.stringify(fixtures.archive)})`,
					),
					true,
				);
				const canCopyArchiveId = await browser.evaluate(
					`Array.from(document.querySelectorAll('button')).some(button => button.textContent.includes('Copy archive ID'))`,
				);
				assert.equal(canCopyArchiveId, true);
				const hasPathControls = await browser.evaluate(
					`!document.querySelector('[data-crm-manage]') && !document.querySelector('[data-crm-path]')`,
				);
				assert.equal(hasPathControls, true);
				const background = await browser.evaluate("getComputedStyle(document.body).backgroundColor");
				await browser.colorScheme("dark");
				await browser.wait(`getComputedStyle(document.body).backgroundColor !== ${JSON.stringify(background)}`);
				for (const viewport of [PHONE, narrow, DESKTOP]) {
					await browser.size(viewport);
					for (const scheme of ["light", "dark"] as const) {
						await browser.colorScheme(scheme);
						await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
						assert.equal(await browser.evaluate(`document.documentElement.scrollWidth <= innerWidth`), true);
						await shot(
							browser,
							`crm-archive-${viewport === DESKTOP ? "desktop" : viewport === PHONE ? "phone" : "narrow"}-${scheme}`,
						);
					}
				}

				await page.open(
					targetPath([pi], { kind: "thing", thing: fixtures.contact, workspace: pi }, { kind: "settings" }),
				);
				const read = `document.querySelector('[data-crm-read-record]')`;
				await browser.wait(`!!(${read})`);
				assert.equal(
					await browser.evaluate(`document.body.innerText.includes('Read the linked record to see its fields.')`),
					true,
				);
				await browser.evaluate(`${read}.focus()`);
				await browser.enter();
				const fields = `document.querySelectorAll('[data-crm-record-field]')`;
				await browser.wait(`${fields}.length >= 4`);
				assert.equal(await browser.evaluate(`document.body.innerText.includes('Taylor Example')`), true);
				const recordLabels = await browser.evaluate<boolean>(
					`(() => { const text = document.querySelector('[data-crm-record]').textContent; return ['Name', 'Created', 'Record number'].every(label => text.includes(label)) && !text.includes('created at'); })()`,
				);
				assert.equal(recordLabels, true);
				assert.equal(
					await browser.evaluate(
						`document.querySelector('[data-crm-record]').textContent.includes('<img src=x') && !document.querySelector('[data-crm-record] img')`,
					),
					true,
				);
				await browser.wait(
					`Array.from(document.querySelectorAll('output')).some(el => el.textContent.includes('Linked record loaded.'))`,
				);
				for (const viewport of [DESKTOP, PHONE, narrow]) {
					await browser.size(viewport);
					for (const scheme of ["light", "dark"] as const) {
						await browser.colorScheme(scheme);
						await browser.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
						assert.equal(
							await browser.evaluate(
								`document.activeElement === ${read} && document.documentElement.scrollWidth <= innerWidth && Array.from(${fields}).every(el => { const box = el.getBoundingClientRect(); return box.left >= -1 && box.right <= innerWidth + 1; })`,
							),
							true,
						);
						await shot(
							browser,
							`crm-record-${viewport === DESKTOP ? "desktop" : viewport === PHONE ? "phone" : "narrow"}-${scheme}`,
						);
					}
				}

				const things = await thingsStore(server.host, context);
				const role = (role: "viewer" | "none") =>
					things.setRole(
						{
							workspace: pi,
							thing: fixtures.archive,
							party: { kind: "person", person: as.person },
							role,
							source: { kind: "plugin", plugin: crmPlugin.name },
							by: { kind: "plugin", plugin: crmPlugin.name },
						},
						context,
					);
				await role("none");
				await browser.wait(
					`!(${read}) && ${fields}.length === 0 && document.body.innerText.includes('Your access does not include reading this linked record.')`,
				);
				await role("viewer");
				await browser.wait(`!!(${read}) && ${fields}.length === 0`);

				await server.host.root(async (ctx) => {
					const ref = await ctx.get(ArchiveKind.contract, { workspace: pi, thing: fixtures.archive });
					const preview = (await ref.forgetPreview!({ contactId: 1 }, ctx)).data as { previewHash: string };
					await ref.forget!({ contactId: 1, apply: true, previewHash: preview.previewHash }, ctx);
				}, context);
				await page.open(
					targetPath([pi], { kind: "thing", thing: fixtures.contact, workspace: pi }, { kind: "settings" }),
				);
				await browser.wait(`!!(${read})`);
				await browser.evaluate(`${read}.click()`);
				await browser.wait(
					`document.querySelector('[data-crm-empty]')?.textContent.includes('This record is no longer in the archive.')`,
				);
				await shot(browser, "crm-record-empty-light");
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
