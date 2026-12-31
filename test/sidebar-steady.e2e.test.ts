// The Projects section stays put while a person goes from page to page: it reads one list for as long as the sidebar
// stands, so no step takes it (or the rows it keeps out of the tree) away for a moment.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, Workspace } from "@earendil-works/pi-roam/v1";
import { DESKTOP, type OpenedPage, openPage, owner } from "@earendil-works/pi-roam/v1/testing";
import { knownConflicts } from "./card-conflicts.ts";
import { pluginCopy } from "./plugin-copy.ts";

let copy: Awaited<ReturnType<typeof pluginCopy>>;
let page: OpenedPage;

beforeEach(async () => {
	copy = await pluginCopy();
	page = await openPage(
		{ plugins: [copy.dir], as: owner, viewport: DESKTOP, ownServer: "each case builds its own copy" },
		context,
	);
	await knownConflicts(page.browser);
});
afterEach(async () => {
	try {
		await page?.close(context);
	} finally {
		await copy?.remove();
	}
});

/** Notes every change of the page after which the section is gone, or a project it lists shows in the tree too. */
const WATCH = `(() => {
	window.unsteady = [];
	const look = () => {
		if (document.querySelector("[data-projects-section]") === null) window.unsteady.push("section gone");
		const listed = [...document.querySelectorAll("[data-coding-places] [data-coding-item]")]
			.filter((item) => item.textContent.startsWith("Project ") && item.checkVisibility());
		if (listed.length > 0) window.unsteady.push("shown twice");
	};
	new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
})()`;

it("keeps the Projects section in place from one page to the next", async () => {
	const { server, browser } = page;
	const pi = await server.host.root(
		async (ctx) => (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace,
		context,
	);
	await page.open(`/w/${pi}?app=pi.coding.app`);
	for (const name of ["Project one", "Project two"]) {
		await browser.click("[data-projects-new]");
		await browser.settled('input[aria-label="Project name"]');
		await browser.type('input[aria-label="Project name"]', name);
		await browser.click('[data-sheet-frame] button[type="submit"]');
		await browser.wait(
			`[...document.querySelectorAll('[data-projects-row]')].some((row) => row.textContent.includes(${JSON.stringify(name)}))`,
		);
		await browser.wait("document.querySelector('[data-sheet-frame]') === null");
	}
	const link = (name: string) =>
		`[...document.querySelectorAll('[data-projects-row] a')].find((row) => row.textContent.includes(${JSON.stringify(name)}))`;
	await browser.wait(`${link("Project one")} !== undefined && ${link("Project two")} !== undefined`);
	await browser.evaluate("new Promise((done) => setTimeout(done, 800))");
	await browser.evaluate(WATCH);
	const seen: Record<string, unknown> = {};
	for (const name of ["Project one", "Project two", "Project one"]) {
		const from = await browser.evaluate("location.pathname");
		await browser.wait(`${link(name)} !== undefined`);
		await browser.evaluate(`${link(name)}.click()`);
		await browser.wait(`location.pathname !== ${JSON.stringify(from)}`);
		await browser.evaluate("new Promise((done) => setTimeout(done, 800))");
		seen[`${Object.keys(seen).length + 1}. to ${name}`] = await browser.evaluate(
			"(() => { const all = [...new Set(window.unsteady)].join(', '); window.unsteady.length = 0; return all; })()",
		);
	}
	assert.deepEqual(seen, { "1. to Project one": "", "2. to Project two": "", "3. to Project one": "" });
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});
