// Standalone HTML in Chromium: geometry, accessible names, theme and local interaction.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { BROWSER_SKIP, Browser, DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { renderTimeline, validateSnapshot } from "../timeline-render.ts";

async function tab(page: Browser, backwards = false) {
	for (const type of ["keyDown", "keyUp"]) {
		await page.call("Input.dispatchKeyEvent", {
			type,
			key: "Tab",
			code: "Tab",
			windowsVirtualKeyCode: 9,
			modifiers: backwards ? 8 : 0,
		});
	}
}

function luminance(rgb: number[]) {
	const linear = rgb.map((value) => {
		const channel = value / 255;
		return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

async function checkContrast(page: Browser) {
	const colors = await page.evaluate<number[][]>(`(() => {
		const canvas = document.createElement('canvas');
		const ctx = canvas.getContext('2d');
		const rgb = color => {
			ctx.fillStyle = color;
			ctx.fillRect(0, 0, 1, 1);
			return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
		};
		const search = getComputedStyle(document.querySelector('#search'));
		const filter = getComputedStyle(document.querySelector('#filters button[aria-pressed=false]'));
		const colors = [getComputedStyle(document.body).backgroundColor, search.borderTopColor, filter.borderTopColor];
		if (document.activeElement?.matches('#search:focus-visible')) colors.push(search.outlineColor);
		return colors.map(rgb);
	})()`);
	const [background, ...boundaries] = colors.map(luminance);
	for (const boundary of boundaries) {
		const contrast = (Math.max(background, boundary) + 0.05) / (Math.min(background, boundary) + 0.05);
		assert.ok(contrast >= 3, `Control boundaries and focus rings need 3:1 contrast; got ${contrast.toFixed(2)}:1`);
	}
}

it(
	"keeps keyboard search and filters usable through live theme changes at both widths",
	{ skip: BROWSER_SKIP },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "roam-crm-timeline-"));
		let page: Browser | undefined;
		try {
			page = await Browser.start();
			const html = join(root, "timeline.html");
			await writeFile(
				html,
				renderTimeline(
					validateSnapshot({
						title: "Example timeline",
						generatedAt: "2026-09-10T12:00:00Z",
						timezone: "UTC",
						threads: [
							{
								id: "review",
								title: "Sample review correspondence",
								kind: "review",
								events: [
									{
										id: "one",
										occurredAt: "2026-09-01T10:00:00Z",
										direction: "out",
										type: "email",
										actor: "Taylor Example",
										summary: "Pitched a sample review",
										source: "crm",
										sourceId: 1,
									},
									{
										id: "two",
										occurredAt: "2026-09-02T12:00:00Z",
										direction: "in",
										type: "email",
										actor: "Riley Example",
										summary: "Confirmed delivery date",
										source: "crm",
										sourceId: 2,
									},
								],
							},
							{ id: "job", title: "Consultation about a job", kind: "job", events: [] },
						],
					}),
				),
				"utf8",
			);
			for (const viewport of [DESKTOP, { ...PHONE, width: 320 }]) {
				await page.size(viewport);
				await page.colorScheme("light");
				await page.open(pathToFileURL(html).href);
				await page.wait("document.querySelectorAll('#grid h2').length === 2");
				const light: string = await page.evaluate<string>("getComputedStyle(document.body).backgroundColor");
				await checkContrast(page);
				await page.colorScheme("dark");
				await page.reload();
				await page.wait("document.querySelectorAll('#grid h2').length === 2");
				assert.notEqual(await page.evaluate("getComputedStyle(document.body).backgroundColor"), light);
				await checkContrast(page);
				assert.equal(await page.text("#filters button[aria-pressed=true]"), "All");
				assert.equal(
					await page.text("#grid time"),
					await page.evaluate(
						`new Intl.DateTimeFormat(undefined,{timeZone:'UTC',year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date('2026-09-01T10:00:00Z'))`,
					),
				);
				assert.equal(await page.text("#grid .gap"), "1 d 2 h after previous");
				assert.equal(await page.text(".item.out .source"), "Outgoing · email · crm #1");
				assert.equal(await page.text('label[for="search"]'), "Search threads and summaries");
				await tab(page);
				assert.equal(await page.evaluate("document.activeElement?.id"), "search");
				await tab(page);
				assert.equal(await page.evaluate("document.activeElement?.textContent"), "All");
				await tab(page);
				assert.equal(await page.evaluate("document.activeElement?.textContent"), "Review");
				await page.enter();
				assert.equal(await page.text("#filters button[aria-pressed=true]"), "Review");
				await tab(page, true);
				await tab(page, true);
				assert.equal(await page.evaluate("document.activeElement?.id"), "search");
				await page.call("Input.insertText", { text: "no matches" });
				assert.equal(await page.text("#shown[role=status]"), "No matching interaction threads");
				await page.evaluate("document.querySelector('#search').select()");
				await page.call("Input.insertText", { text: "delivery" });
				await page.evaluate("document.querySelector('#search').setSelectionRange(2, 5)");
				for (const scheme of ["light", "dark"] as const) {
					await page.colorScheme(scheme);
					await page.wait(`matchMedia('(prefers-color-scheme: ${scheme})').matches`);
					assert.equal(
						(await page.evaluate("getComputedStyle(document.body).backgroundColor")) === light,
						scheme === "light",
					);
					const searchFocused: boolean = await page.evaluate(
						"document.activeElement?.matches('#search:focus-visible')",
					);
					assert.equal(searchFocused, true);
					const search: { selection: [string, number, number]; visibleOutline: boolean } =
						await page.evaluate(`(() => {
						const input = document.querySelector('#search');
						const style = getComputedStyle(input);
						return {
							selection: [input.value, input.selectionStart, input.selectionEnd],
							visibleOutline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2,
						};
					})()`);
					assert.deepEqual(search, { selection: ["delivery", 2, 5], visibleOutline: true });
					assert.equal(await page.text("#filters button[aria-pressed=true]"), "Review");
					assert.equal(await page.text("#shown[role=status]"), "1 of 2 threads");
					assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
					await checkContrast(page);
				}
			}
			assert.deepEqual(page.errors, []);
		} finally {
			try {
				await page?.close();
			} finally {
				await rm(root, { force: true, recursive: true });
			}
		}
	},
);
