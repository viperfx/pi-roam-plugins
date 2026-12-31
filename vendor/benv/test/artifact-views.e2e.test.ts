// What the panel draws of an artifact the person hasn't opened: documents and boards as they are, of a widget or another
// plugin's artifact the icon alone. What isn't opened takes no keyboard and loads nothing from outside.
import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type KindName,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	sessionOf,
	type ThingId,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids, type OpenedPage, openPage, owner, within } from "@earendil-works/pi-roam/v1/testing";
import { ProjectKind } from "../contract.ts";
import { isPlain, widgetOf } from "../src/panel/artifact-kinds.ts";
import { knownConflicts } from "./card-conflicts.ts";
import { MODELS, modelsByTask } from "./models-by-task.ts";
import { pluginCopy } from "./plugin-copy.ts";

let copy: Awaited<ReturnType<typeof pluginCopy>>;
let page: OpenedPage;
beforeEach(async () => {
	copy = await pluginCopy();
	const models = await modelsByTask(join(await realpath(await mkdtemp(join(tmpdir(), "pi-projects-"))), "models"));
	page = await openPage(
		{
			plugins: [copy.dir, models],
			as: owner,
			viewport: DESKTOP,
			colorScheme: "dark",
			idleMs: 60_000,
			ownServer: "each case builds its own copy",
		},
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

const as = async <T>(work: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
	(await page.server.client(page.as, context)).root(work, context);
const shot = async (name: string) => {
	const folder = process.env.PROJECTS_SHOTS;
	if (folder !== undefined) await page.browser.screenshot(`${folder}/${name}.png`);
};
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A widget that says its number to the orchestrator as it loads, asks for the keyboard and loads from `outside`. */
const html = (
	n: number,
	outside: string,
) => `<!doctype html><p id="p">…</p><input id="i"><img src="${outside}/a.png"><script>
p.textContent = "Drawn ${n}"; pi.send(${n}); fetch("${outside}/b").catch(() => {});
const ask = () => { focus(); i.focus(); }; ask(); setInterval(ask, 20);</script>`;

/** An address outside of Pi, and how many connections it saw. */
async function outsideOf() {
	let seen = 0;
	const server = createServer((socket) => {
		seen += 1;
		socket.destroy();
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return {
		// Https, as a widget may load nothing else: that a connection comes is what counts, not that it is answered.
		address: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
		seen: () => seen,
		close: () => server.close(),
	};
}

/** A project with a widget that a custom view shows. */
async function world(outside: string) {
	return as(async (ctx) => {
		const top = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const provider = await top.makeThing!(
			{ kind: `${MODELS}.faux` as KindName, name: "Faux", input: { script: [JSON.stringify({ main: ["Seen."] })] } },
			ctx,
		);
		const model = { provider: provider.thing, model: ids.model("faux-1"), thinking: "off" } as const;
		const made = await top.makeWorkspace!(
			{ kind: SessionWorkspace.name, name: "Films", input: { model } } as never,
			ctx,
		);
		const { workspace } = made as { workspace: WorkspaceId };
		const here = await ctx.get(Workspace, { workspace });
		const { thing } = await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx);
		const widget = (
			await here.makeThing!({ kind: WidgetKind.name, name: "Budget", input: { html: html(1, outside) } }, ctx)
		).thing;
		const plan = {
			name: "Plan",
			input: { markdown: `# Launch\n\n![A picture](${outside}/c.png)\n\n<img src="${outside}/d.png">` },
		};
		await here.makeThing!({ kind: "pi.markdown-documents.document" as KindName, ...plan }, ctx);
		await here.makeThing!({ kind: "pi.canvas.board" as KindName, name: "Sketch", input: {} } as never, ctx);
		const project = await ctx.get(ProjectKind.contract, { workspace, thing: thing as never });
		const edit = withTicks(project, "edit")!;
		const { view } = await edit.addView({}, ctx);
		await edit.setView({ view, artifact: { thing: widget, name: "Budget" } }, ctx);
		return { workspace, widget, path: `/w/${top.info.value.workspace}/${workspace}?app=pi.coding.app` };
	});
}

const write = (workspace: WorkspaceId, widget: ThingId, n: number, outside: string) =>
	as(async (ctx) => {
		const ref = await ctx.get(WidgetKind.contract, { workspace, thing: widgetOf(widget)! });
		await withTicks(ref, "write")!.writeVersion({ html: html(n, outside) }, ctx);
	});

/** The numbers the orchestrator was sent, in order. */
const sent = (workspace: WorkspaceId, count: number) =>
	as(async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace, kind: AgentKind.name, from: "" });
		const { rows } = await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx));
		const agent = await ctx.get(AgentKind.contract, { workspace, thing: idOf(AgentKind, rows[0]!)! });
		const conversation = (await until(agent.main!, (key) => key !== null, within("the conversation", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session: sessionOf(workspace), conversation });
		const numbers = (view: unknown) =>
			(view as { entries: { kind: string; model?: unknown }[] }).entries
				.filter(({ kind }) => kind === "pi.html-widgets.send")
				.map(({ model }) => Number(/>(\d+)<\/widget-send>/.exec(JSON.stringify(model))?.[1]));
		const view = await until(
			withTicks(feed, "read")!.view,
			(now) => now !== null && numbers(now).length >= count,
			within(`${count} sends`, ctx),
		);
		return numbers(view);
	});

const COMPOSER = '[data-coding-session] [contenteditable="true"]';

/** The person writes in the chat for a while: every letter arrives there. */
async function writesOn(text: string) {
	const { browser } = page;
	await browser.click(COMPOSER);
	for (const key of text) {
		await browser.call("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
		await browser.call("Input.dispatchKeyEvent", { type: "keyUp", key });
		await pause(30);
	}
	const composer = `document.querySelector(${JSON.stringify(COMPOSER)})`;
	assert.equal(await browser.evaluate(`${composer}.contains(document.activeElement)`), true, "the keyboard stays");
	assert.ok((await browser.text(COMPOSER)).includes(text), await browser.text(COMPOSER));
}

it("runs nothing of a widget until the person opens it, and again once it is another version", async () => {
	const { browser, server } = page;
	const outside = await outsideOf();
	try {
		const { workspace, widget, path } = await world(outside.address);
		await page.open(path);
		await browser.settled(COMPOSER);
		await browser.wait("document.querySelectorAll('[data-projects-artifact]').length === 3");
		await browser.wait("document.querySelector('[data-projects-artifact]') !== null");
		// Each card in sight once, so that all that may be drawn is.
		for (const at of [1, 2, 0]) {
			await browser.evaluate(
				`document.querySelectorAll('[data-projects-artifact]')[${at}].scrollIntoView({ inline: "center" })`,
			);
			await pause(700);
		}
		await shot("w1-cards");
		await writesOn("Ship it on the twentieth");
		assert.equal(await browser.evaluate("document.querySelectorAll('iframe').length"), 0);
		assert.deepEqual(await sent(workspace, 0), []);
		assert.equal(outside.seen(), 0, "nothing loaded from outside");

		// Opened by a press on its tab, it does all it can.
		const view = "document.querySelector('[data-projects-tab=\"view\"]')";
		await browser.evaluate(`${view}.click()`);
		await browser.settled('[data-projects-view="shown"] iframe');
		assert.deepEqual(await sent(workspace, 1), [1]);
		await pause(500);
		assert.ok(outside.seen() > 0, "the address is one a widget reaches");
		// The version they had open opens again with the panel.
		await browser.reload();
		await browser.settled('[data-projects-view="shown"] iframe');
		assert.deepEqual(await sent(workspace, 2), [1, 1]);

		await page.open("/_pi-roam/signed-in");
		await write(workspace, widget, 2, outside.address);
		await pause(500);
		const before = outside.seen();
		await page.open(path);
		await browser.settled("[data-projects-view-open]");
		await pause(500);
		await shot("w2-view-closed");
		await writesOn("Wait for the maps");
		assert.equal(await browser.evaluate("document.querySelectorAll('iframe').length"), 0);
		assert.deepEqual(await sent(workspace, 2), [1, 1]);
		assert.equal(outside.seen(), before);
		await browser.click("[data-projects-view-open]");
		await browser.settled('[data-projects-view="shown"] iframe');
		assert.deepEqual(await sent(workspace, 3), [1, 1, 2]);
		// While it is open they see it change, as in Pi's own view.
		await write(workspace, widget, 3, outside.address);
		assert.deepEqual(await sent(workspace, 4), [1, 1, 2, 3]);
		assert.deepEqual(browser.errors, []);
		assert.deepEqual(server.errors, []);
	} finally {
		outside.close();
	}
});

it("draws only documents and boards unopened", () => {
	for (const kind of ["pi.markdown-documents.document", "pi.canvas.board"]) assert.equal(isPlain(kind), true, kind);
	for (const kind of [WidgetKind.name, "acme.charts.chart"]) assert.equal(isPlain(kind), false, kind);
});
