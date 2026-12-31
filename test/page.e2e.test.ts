// The whole plugin in the real app, in a browser, with real workers and a scripted model: a person makes a project in
// the sidebar and gives the orchestrator a task; its thread shows in the panel as needing them; they open it, resolve
// it, and take the project off the sidebar's list.
// `PROJECTS_SHOTS=<folder>` keeps a screenshot of each step.
import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	type KindName,
	PI_WORKSPACE,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	DESKTOP,
	type OpenedPage,
	openPage,
	owner,
	PHONE,
	TEST_MODEL_PROVIDER,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import { type Place, ProjectKind } from "../contract.ts";
import { knownConflicts } from "./card-conflicts.ts";
import { pluginCopy } from "./plugin-copy.ts";

let copy: Awaited<ReturnType<typeof pluginCopy>>;
let page: OpenedPage;

/** A `gh` that opens pull request 7 and says how each stands: from 20 on merged, else open with a failed check. */
const GH = `#!/bin/sh
if [ "$1" = api ]; then echo maya; exit; fi
if [ "$2" = create ]; then echo "https://github.com/acme/films/pull/7"; exit; fi
case "$3" in
*/pull/2?) echo '{"state":"MERGED","isDraft":false,"title":"Older work","author":{"login":"maya"},"statusCheckRollup":[]}' ;;
*) echo '{"state":"OPEN","isDraft":false,"title":"Export comments","author":{"login":"maya"},"headRefOid":"abc1234def","statusCheckRollup":[{"conclusion":"FAILURE"}]}' ;;
esac
`;

beforeEach(async () => {
	const bin = await mkdtemp(join(tmpdir(), "pi-projects-gh-"));
	await writeFile(join(bin, "gh"), GH);
	await chmod(join(bin, "gh"), 0o755);
	process.env.BENV_PROJECTS_WATCH_MS = "1500";
	process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
	copy = await pluginCopy();
	page = await openPage(
		{
			plugins: [copy.dir, TEST_MODEL_PROVIDER],
			as: owner,
			viewport: DESKTOP,
			colorScheme: "dark",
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

type Ctx = Parameters<Parameters<OpenedPage["server"]["host"]["root"]>[0]>[0];

/** The project of `session`, once it is made. */
async function projectOf(ctx: Ctx, session: WorkspaceId) {
	const things = await ctx.get(ThingsList, { workspace: session, kind: ProjectKind.name, from: "" });
	const { rows } = await until(things.list, (list) => list.rows.length > 0, ctx);
	return ctx.get(ProjectKind.contract, { workspace: session, thing: idOf(ProjectKind, rows[0]!)! });
}

const shot = async (name: string) => {
	const folder = process.env.PROJECTS_SHOTS;
	if (folder !== undefined) await page.browser.screenshot(`${folder}/${name}.png`);
};

it("runs a project from its first message to a resolved thread", async () => {
	const { server, browser } = page;
	const pi = await server.host.root(
		async (ctx) => (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace,
		context,
	);
	// Each conversation takes the script from its start: the orchestrator spawns; the thread's own spawn is refused
	// (only the main agent may), and both then write a note and ask.
	await testModelProvider(
		server,
		{
			workspace: pi,
			by: page.as,
			script: [
				callAnswer("codemode", {
					code: 'const task = "Send comments to the agent."; let name = "It waited"; try { await tools.pi__subagents__tools__spawn({ name, task, once: true }); } catch (error) { if (String(error).includes("never waits")) name = "Export comments"; } return await tools.pi__subagents__tools__spawn({ name, task });',
				}),
				callAnswer("codemode", {
					code: 'const here = (await tools.bash({ command: "mkdir -p films outside && echo one > notes.md && echo two > films/cut.txt && pwd" })).output.trim(); await tools.benv__projects__project__add_files({ paths: [here + "/films/cut.txt"] }); await tools.benv__projects__project__remember({ line: "Films are 1080p" }); await tools.bash({ command: "git init -q repo && cd repo && git -c user.name=T -c user.email=t@t commit -qm one --allow-empty" }); const tree = await tools.benv__projects__project__make_worktree({ repo: here + "/repo", branch: "t" + Date.now() + Math.floor(Math.random() * 1e6) }); const now = (await tools.bash({ command: "pwd" })).output.trim(); await tools.benv__projects__project__remove_worktree({ folder: tree.folder }); const back = (await tools.bash({ command: "pwd" })).output.trim(); if (now === tree.folder && back.endsWith("/repo")) await tools.benv__projects__project__remember({ line: "A thread moved" }); const doc = await tools.pi__markdown_documents__document__make({ name: "Film studio", markdown: "# Films" }); await tools.benv__projects__project__show_artifact({ artifact: doc.document }); const png = "iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAABD0lEQVR42u3cMQ0AIAxFwapjwRpeWNCEjnro0KG5hP0n79aG+HeX3zqv/Oz27IbQgIUGLDRgwIDtArYL2C5gwEIDFhqw0IDtArYL2C5gwEIDFhqw0IABtwKLNXsXMGChAQsNGDBgu4DtArYLGLDQgIUGLDRgu4DtArYLGLDQgIUGLDRgwL3AYrmqFBqw0IABA7YL2C5gu4ABCw1YaMBCA7YL2C5gu4ABCw1YaMBCAwYM2K5/suy6qrQLGLDQgIUGLDRgu4DtArYLGLDQgIUGLDRgu4DtArYLGLDQgIUGLLR/siC5qrQL2C5gu4ABCw1YaMBCA7YL2C5gu4ABCw1YaMBCAwYM2C5gu4ABCz16NwETKTm39+H1IwAAAABJRU5ErkJggg=="; await tools.bash({ command: "echo " + png + " | base64 -d > frame.png; gh pr create --fill" }); await tools.benv__projects__project__add_files({ paths: [here + "/frame.png"] }); for (const n of [21, 22, 23]) await tools.benv__projects__project__note({ line: "The export works", status: "ready", pull_request: "https://github.com/acme/films/pull/" + n });  return await tools.pi__things__workspace__ask({ question: "Should resolved comments be sent too?", choices: ["Yes", "No"] });',
				}),
				"The export works. I need one decision.",
				"I started a thread for the export.",
				"Thanks.",
			],
		},
		context,
	);
	await page.open(`/w/${pi}?app=pi.coding.app`);
	await browser.settled("[data-projects-new]");
	await shot("1-sidebar");
	await browser.click("[data-projects-new]");
	await browser.settled('input[aria-label="Project name"]');
	await browser.type('input[aria-label="Project name"]', "Hunk comments");
	await shot("2-new-project");
	await browser.click('[data-sheet-frame] button[type="submit"]');
	await browser.settled("[data-projects-panel]");
	await browser.settled("[data-projects-row]");
	await shot("3-empty-project");
	assert.match(
		await browser.evaluate("[...document.querySelectorAll('[role=\"tab\"]')].map((e) => e.textContent).join()"),
		/Project/,
	);
	// Ways to begin, gone once something was asked; the empty panel says what will show there.
	await browser.settled("[data-projects-no-threads]");
	await browser.settled("[data-projects-starters] button");
	assert.equal(
		await browser.evaluate(
			"document.querySelector('[data-projects-starters]').closest('[data-transcript]') !== null",
		),
		true,
		"in the conversation, not under the composer",
	);
	await shot("3a-ways-to-begin");
	await browser.click("[data-projects-starters] button:nth-of-type(3)");
	await browser.wait(
		"document.querySelector('[data-coding-session] [contenteditable=\"true\"]').textContent.includes('Help me plan')",
	);
	await shot("3b-starter");
	await browser.type('[data-coding-session] [contenteditable="true"]', "Let people comment on a line.");
	await browser.enter();
	await browser.settled('[data-projects-group="needs"] [data-projects-thread]');
	assert.equal(await browser.evaluate("document.querySelector('[data-projects-starters]')"), null);
	// Not `settled`: the dot takes no pointer, the row under it does.
	await browser.wait(`document.querySelector('[data-projects-row] [aria-label="Needs you"]')?.checkVisibility()`);
	assert.match(await browser.text('[data-projects-group="needs"]'), /Should resolved comments be sent too\?/);
	assert.match(await browser.text("[data-projects-thread]"), /Export comments/, "a waiting spawn was refused");
	// What it made: the pull request gh opened, those it named, its picture; and a dot, as nobody opened it yet.
	await browser.wait("document.querySelector('[data-projects-pull=\"open\"]')?.textContent.includes('#7')");
	await browser.wait("document.querySelector('[data-projects-pull=\"merged\"]')?.textContent.includes('3 merged')");
	await browser.wait("document.querySelector('[data-projects-outputs] [data-projects-thumbnail=\"drawn\"]') !== null");
	await browser.wait("document.querySelector('[data-projects-new-activity]') !== null");
	await browser.wait("document.querySelector('[data-projects-artifact]')?.textContent.includes('Film studio')");
	await browser.evaluate("new Promise((done) => setTimeout(done, 1200))");
	await shot("4-needs-you");
	await browser.click("[data-projects-thread]");
	await browser.settled("[data-projects-thread-view] [contenteditable='true']");
	await shot("5-thread");
	// The failed check of the pull request it opened reaches the thread by itself, once.
	const heard =
		"document.querySelector('[data-projects-thread-view]').textContent.split('Checks failed on your pull request').length - 1";
	await browser.wait(`${heard} > 0`);
	await browser.evaluate("new Promise((done) => setTimeout(done, 4000))");
	assert.equal(await browser.evaluate(heard), 1);
	await shot("5b-woken");
	await browser.click('[data-projects-thread-view] [aria-label="Back to threads"]');
	await browser.settled("[data-projects-thread]");
	await browser.wait("document.querySelector('[data-projects-new-activity]') === null");
	// The project shows once: the tree below leaves out what the section lists.
	await browser.wait("document.querySelector('[data-coding-places] [data-coding-item]') !== null");
	await browser.wait("!document.querySelector('[data-coding-places] [data-coding-item]').checkVisibility()");
	// Context: the instructions, there again after a reload; the project's folder, what an agent added and made.
	const toContext = async () => {
		await browser.click('[data-projects-panel] [aria-pressed="false"]');
		await browser.settled('[data-projects-text="instructions"]');
	};
	const listed = (name: string, list = "files") =>
		`[...document.querySelectorAll('[data-projects-${list}] [data-projects-item]')].some((e) => e.textContent.includes(${JSON.stringify(name)}))`;
	await toContext();
	for (const name of ["films", "notes.md", "cut.txt", "Film studio"]) await browser.wait(listed(name));
	await browser.type('[data-projects-text="instructions"]', "Ship inline comments");
	// Saved by itself once the typing stops, the focus still in the field.
	await browser.evaluate("new Promise((done) => setTimeout(done, 1500))");
	// What an agent remembered, and a person's addition to it.
	const memory = "document.querySelector('[data-projects-text=\"memory\"]')";
	await browser.wait(`${memory}.value.includes('- Films are 1080p')`);
	await browser.wait(`${memory}.value.includes('- A thread moved')`);
	await browser.type("[data-projects-text='memory']", " and 24 fps");
	await browser.evaluate("new Promise((done) => setTimeout(done, 1500))");
	// A picture uploaded through the + menu's input gets a thumbnail.
	await browser.evaluate(`(async () => {
		const canvas = Object.assign(document.createElement("canvas"), { width: 300, height: 200 });
		const pen = canvas.getContext("2d");
		pen.fillStyle = "#4a90b8"; pen.fillRect(0, 0, 300, 200);
		pen.fillStyle = "#e8b04a"; pen.fillRect(100, 50, 100, 100);
		const blob = await new Promise((done) => canvas.toBlob(done));
		const data = new DataTransfer();
		data.items.add(new File([blob], "comparison.png", { type: "image/png" }));
		const input = document.querySelector("[data-projects-upload]");
		input.files = data.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	await browser.wait(listed("comparison.png"));
	await browser.wait("document.querySelector('[data-projects-thumbnail=\"drawn\"]') !== null");
	// A tall one shows its top.
	await browser.evaluate(`(async () => {
		const canvas = Object.assign(document.createElement("canvas"), { width: 100, height: 400 });
		const pen = canvas.getContext("2d");
		pen.fillStyle = "#000"; pen.fillRect(0, 0, 100, 400);
		pen.fillStyle = "#f00"; pen.fillRect(0, 0, 100, 50);
		const data = new DataTransfer();
		data.items.add(new File([await new Promise((done) => canvas.toBlob(done))], "tall.png", { type: "image/png" }));
		const input = document.querySelector("[data-projects-upload]");
		input.files = data.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	await browser.wait(
		"[...document.querySelectorAll('[data-projects-item]')].find((e) => e.textContent.includes('tall.png'))?.querySelector('[data-projects-thumbnail=\"drawn\"] canvas')?.getContext('2d').getImageData(36, 4, 1, 1).data[0] > 200",
	);
	// Pinned by its button, and by a drag onto the zone.
	await browser.evaluate(
		"[...document.querySelectorAll('[data-projects-pin=\"all\"]')].find((e) => e.getAttribute('aria-label') === 'Pin notes.md').click()",
	);
	await browser.wait(listed("notes.md", "pinned"));
	// With something pinned, the place to drop on shows only while something is dragged.
	assert.equal(await browser.evaluate("document.querySelector('[data-projects-drop]')"), null);
	await browser.evaluate(`(() => {
		window.dragged = new DataTransfer();
		const row = [...document.querySelectorAll("[data-projects-files] [data-projects-item]")].find((e) => e.textContent.includes("Film studio"));
		row.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: window.dragged }));
		row.dispatchEvent(new DragEvent("dragenter", { bubbles: true, dataTransfer: window.dragged }));
	})()`);
	await browser.settled("[data-projects-drop]");
	await browser.evaluate(
		"document.querySelector('[data-projects-drop]').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.dragged }))",
	);
	await browser.wait(listed("Film studio", "pinned"));
	await shot("6-context");
	// A long text is cut until asked for whole.
	await browser.type("[data-projects-text='memory']", "\nA line of memory".repeat(40));
	await browser.click('[data-projects-whole="memory"]');
	await browser.wait("document.querySelector('[data-projects-whole=\"memory\"]').textContent === 'Show less'");
	await browser.evaluate("new Promise((done) => setTimeout(done, 1500))");
	await browser.reload();
	await browser.settled('[data-projects-text="instructions"]');
	await browser.wait(
		"document.querySelector('[data-projects-text=\"instructions\"]').value === 'Ship inline comments'",
	);
	await browser.wait(`${memory}.value.includes('24 fps')`);
	await browser.wait(listed("comparison.png"));
	await browser.wait(listed("notes.md", "pinned"));
	// Taken off the project again; what is in the folder has no such button.
	await browser.evaluate(
		"document.querySelector('[data-projects-files] [aria-label$=\"comparison.png from the project\"]').click()",
	);
	await browser.wait(`!${listed("comparison.png")}`);
	assert.equal(
		await browser.evaluate("document.querySelector('[aria-label=\"Remove notes.md from the project\"]')"),
		null,
	);
	// Custom views: those the two agents showed their documents in, and one a person adds, still empty.
	const tabs = "[...document.querySelectorAll('[data-projects-tab=\"view\"]')].map((e) => e.textContent).join()";
	await browser.wait(`${tabs} === 'Film studio,Film studio'`);
	await browser.click("[data-projects-add-tab]");
	await browser.click("[data-projects-add-view]");
	await browser.settled('[data-projects-view="empty"]');
	await browser.wait(`${tabs} === 'Film studio,Film studio,Custom view'`);
	await shot("6c-empty-view");
	// Ask Pi leaves a request in the composer, unsent.
	await browser.click("[data-projects-view-ask]");
	const composer = "document.querySelector('[data-coding-session] [contenteditable=\"true\"]')";
	await browser.wait(`${composer}?.textContent.includes('Make an artifact for this project')`);
	await shot("6d-ask-pi");
	await browser.click("[data-projects-view-pick]");
	await browser.settled('[data-projects-pick="Film studio"]');
	await shot("6e-pick-artifact");
	await browser.click('[data-projects-pick="Film studio"]');
	await browser.wait("document.querySelector('[data-projects-view=\"shown\"]')?.textContent.includes('Films')");
	await browser.wait(`${tabs} === 'Film studio,Film studio,Film studio'`);
	await browser.click("[data-projects-view-options]");
	await browser.click('[data-projects-view-act="rename"]');
	await browser.settled("[data-projects-rename-view] input");
	await browser.evaluate(
		"(() => { const field = document.querySelector('[data-projects-rename-view] input'); field.focus(); field.select(); document.execCommand('insertText', false, 'Cutting room'); })()",
	);
	await browser.enter();
	await browser.wait(`${tabs} === 'Film studio,Film studio,Cutting room'`);
	// The sheet closes with a step back in the history, which would call off a reload under way.
	await browser.wait("document.querySelector('[data-projects-rename-view]') === null");
	await browser.reload();
	await browser.settled('[data-projects-view="shown"]');
	await browser.wait(`${tabs} === 'Film studio,Film studio,Cutting room'`);
	await browser.evaluate("new Promise((done) => setTimeout(done, 600))");
	await shot("6f-view");
	// On a phone the tabs scroll, the chosen one in sight and the buttons still there.
	await browser.size(PHONE);
	const toPanel = async () => {
		await browser.evaluate(
			"[...document.querySelectorAll('[role=\"tab\"]')].find((e) => e.textContent.includes('Project')).click()",
		);
		await browser.settled("[data-projects-gear]");
	};
	await toPanel();
	await browser.settled('[data-projects-view="shown"]');
	await browser.evaluate("new Promise((done) => setTimeout(done, 600))");
	await shot("6g-view-phone");
	assert.equal(
		await browser.evaluate(
			"(() => { const tabs = document.querySelector('[data-projects-tabs]'); return tabs.lastElementChild.getBoundingClientRect().right <= tabs.getBoundingClientRect().right + 1; })()",
		),
		true,
		"the whole tab",
	);
	assert.equal(
		await browser.evaluate(
			"(() => { const gear = document.querySelector('[data-projects-gear]')?.getBoundingClientRect(); return gear !== undefined && gear.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth; })()",
		),
		true,
	);
	// In the phone's drawer, whose rows have less padding at their start, the dot stands clear of the name.
	await browser.click("[data-coding-rail-open]");
	await browser.settled("[data-coding-drawer] [data-projects-row]");
	await browser.evaluate("new Promise((done) => setTimeout(done, 600))");
	await shot("6g-drawer-phone");
	const gap = await browser.evaluate(
		"(() => { const row = document.querySelector('[data-coding-drawer] [data-projects-row]'); const dot = row.querySelector('[aria-label=\"Needs you\"]').getBoundingClientRect(); return row.querySelector('[data-coding-row-name]').getBoundingClientRect().left - dot.right; })()",
	);
	assert.ok(Number(gap) >= 4, `the dot is ${gap}px from the name`);
	await browser.escape();
	await browser.wait("document.querySelector('[data-coding-drawer]') === null");
	// Ask Pi there leaves the panel for the conversation, whose composer takes the request once it shows.
	await browser.click("[data-projects-add-tab]");
	await browser.click("[data-projects-add-view]");
	await browser.click("[data-projects-view-ask]");
	await browser.wait(
		`${composer}?.checkVisibility() && ${composer}.textContent.split('Make an artifact').length === 3`,
	);
	await toPanel();
	await browser.settled('[data-projects-view="empty"]');
	await browser.click("[data-projects-view-options]");
	await browser.click('[data-projects-view-act="remove"]');
	await browser.wait(`${tabs} === 'Film studio,Film studio,Cutting room'`);
	await browser.evaluate("[...document.querySelectorAll('[data-projects-tab=\"view\"]')].at(-1).click()");
	await browser.size(DESKTOP);
	await browser.settled("[data-projects-view-options]");
	// Removing a view keeps its artifact, in the other view too.
	await browser.click("[data-projects-view-options]");
	await browser.click('[data-projects-view-act="remove"]');
	await browser.wait(`${tabs} === 'Film studio,Film studio'`);
	await browser.settled("[data-projects-thread]");
	await browser.wait("document.querySelector('[data-projects-artifact]')?.textContent.includes('Film studio')");
	await browser.click('[data-projects-tab="view"]');
	await browser.settled('[data-projects-view="shown"]');
	const session = (await browser.evaluate("location.pathname.split('/')[3]")) as WorkspaceId;
	await server.host.root(
		async (ctx) => {
			const place = await ctx.get(Workspace, { workspace: session });
			const things = await ctx.get(ThingsList, {
				workspace: session,
				kind: "pi.markdown-documents.document" as KindName,
				from: "",
			});
			const { rows } = await until(things.list, (list) => list.rows.length > 0, ctx);
			for (const { thing } of rows) await place.removeThing!({ thing }, ctx);
		},
		context,
		{ principal: page.as },
	);
	await browser.settled('[data-projects-view="gone"]');
	await browser.wait(`${tabs} === 'Custom view,Custom view'`);
	await shot("6h-artifact-gone");
	await browser.click('[data-projects-tab="threads"]');
	await browser.settled("[data-projects-thread]");
	// Resolved from the thread itself: it leaves the open groups and the question stops marking the project.
	await browser.click("[data-projects-thread]");
	await browser.settled("[data-projects-resolve]");
	await browser.click("[data-projects-resolve]");
	await browser.wait("document.querySelector('[data-projects-resolve]')?.textContent === 'Reopen'");
	await browser.click('[data-projects-thread-view] [aria-label="Back to threads"]');
	await browser.settled('[data-projects-group="resolved"]');
	await shot("7-resolved");
	// Off the list, the session is an ordinary one in the tree again.
	await browser.click("[data-projects-row] [data-coding-more]");
	await browser.settled('[role="menu"]');
	await browser.evaluate(
		"[...document.querySelectorAll('[role=\"menuitem\"]')].find((e) => e.textContent.includes('Remove from Projects')).setAttribute('data-test-remove', '')",
	);
	await browser.click("[data-test-remove]");
	await browser.wait("document.querySelector('[data-projects-row]') === null");
	await browser.wait("document.querySelector('[data-coding-places] [data-coding-item]').checkVisibility()");
	// Its menu there puts it back, with what it held.
	await browser.click("[data-coding-places] [data-coding-item] [data-coding-more]");
	await browser.settled('[role="menu"]');
	await shot("7b-add-to-projects");
	await browser.evaluate(
		"[...document.querySelectorAll('[role=\"menuitem\"]')].find((e) => e.textContent.includes('Add to Projects')).setAttribute('data-test-add', '')",
	);
	await browser.click("[data-test-add]");
	await browser.settled("[data-projects-row]");
	await browser.wait("!document.querySelector('[data-coding-places] [data-coding-item]').checkVisibility()");
	await browser.settled('[data-projects-group="resolved"]');
	await toContext();
	await browser.wait(
		"document.querySelector('[data-projects-text=\"instructions\"]').value === 'Ship inline comments'",
	);
	await browser.wait(`${memory}.value.includes('24 fps')`);
	await shot("7c-back-in-projects");
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});

it("refuses a thread on a machine the person didn't tick", async () => {
	const { server, browser } = page;
	const pi = await server.host.root(
		async (ctx) => (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace,
		context,
	);
	await testModelProvider(
		server,
		{
			workspace: pi,
			by: page.as,
			script: [
				callAnswer("codemode", {
					code: 'try { await tools.pi__subagents__tools__spawn({ name: "Here", task: "Go." }); } catch (error) { await tools.benv__projects__project__remember({ line: String(error).slice(0, 300) }); } return 1;',
				}),
				"Done.",
			],
		},
		context,
	);
	await page.open(`/w/${pi}?app=pi.coding.app`);
	await browser.settled("[data-projects-new]");
	await browser.click("[data-projects-new]");
	await browser.settled('input[aria-label="Project name"]');
	await browser.type('input[aria-label="Project name"]', "Spread");
	await browser.click('[data-sheet-frame] button[type="submit"]');
	await browser.settled("[data-projects-panel]");
	const session = (await browser.evaluate("location.pathname.split('/')[3]")) as WorkspaceId;
	await server.host.root(
		async (ctx) => {
			const project = await projectOf(ctx, session);
			const machine = "another-machine" as Place["machine"];
			await project.setPlace!(
				{ machine, place: { machine, name: "workshop", folder: "/home/maya", vms: true } },
				ctx,
			);
		},
		context,
		{ principal: page.as },
	);
	await browser.type('[data-coding-session] [contenteditable="true"]', "Go.");
	await browser.enter();
	await browser.click('[data-projects-panel] [aria-pressed="false"]');
	await browser.wait("document.querySelector('[data-projects-text=\"memory\"]')?.value.includes('chose where')");
	await browser.click('[data-projects-tab="machines"]');
	await browser.settled('[data-projects-place="workshop"]');
	// That machine isn't this Pi's: it can still be unticked.
	await browser.wait(
		"document.querySelector('[data-projects-place=\"workshop\"]').textContent.includes('Removed from Pi')",
	);
	// This device joins it, with its folder and VMs in reach; then the gone one goes, and the last can't.
	const here = '[data-projects-place="This device"]';
	await browser.click(`${here} label`);
	await browser.settled(`${here} [data-projects-vms]`);
	await browser.click(`${here} [data-projects-vms] label`);
	await browser.wait(
		`document.querySelector('${here} [data-projects-vms] [role="checkbox"]').getAttribute('aria-checked') === 'true'`,
	);
	await shot("8-machines");
	await browser.click('[data-projects-place="workshop"] label');
	await browser.wait("document.querySelector('[data-projects-place=\"workshop\"]') === null");
	await browser.wait(
		`document.querySelector('${here} [data-projects-last]')?.textContent.includes('at least one machine')`,
	);
	await shot("8b-last-machine");
	await browser.wait(`document.querySelector('${here} [role="checkbox"]').getAttribute('aria-disabled') === 'true'`);
	// The tab has an address of its own, and the machines are in it alone: the gear keeps the other settings.
	await browser.reload();
	await browser.settled(`[data-projects-machines] ${here} [data-projects-vms]`);
	await browser.click("[data-projects-gear]");
	await browser.settled("[data-projects-settings] [data-projects-reacts]");
	assert.equal(await browser.evaluate("document.querySelector('[data-projects-place]')"), null);
	await shot("9-settings");
	assert.deepEqual(browser.errors, []);
});

it("starts a thread on a ticked machine given by its name, as by its id, and on no other", async () => {
	const { server, browser } = page;
	const asPerson = <V>(work: Parameters<typeof server.host.root<V>>[0]) =>
		server.host.root(work, context, { principal: page.as });
	const pi = await asPerson(
		async (ctx) => (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace,
	);
	const key = Buffer.concat([
		Buffer.from([0, 0, 0, 11]),
		Buffer.from("ssh-ed25519"),
		Buffer.from([0, 0, 0, 32]),
		Buffer.alloc(32, 7),
	]).toString("base64");
	const machines = await asPerson(async (ctx) => {
		const place = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		for (const name of ["workshop", "twin", "twin"])
			await place.makeThing!(
				{
					kind: "pi.ssh.host" as KindName,
					name,
					input: { address: { host: "127.0.0.1" }, hostKeys: [`ssh-ed25519 ${key}`], signIn: { kind: "system" } },
				},
				ctx,
			);
		const list = await ctx.get(Machines, { workspace: pi });
		return (await until(list.machines, ({ rows }) => rows.length === 4, ctx)).rows;
	});
	const id = (name: string) => machines.find((row) => row.name === name)!.machine;
	const asks = ["This device", id("This device"), "this device", "workshop", id("workshop"), "twin", "nowhere"];
	await testModelProvider(
		server,
		{
			workspace: pi,
			by: page.as,
			script: [
				callAnswer("codemode", {
					code: `const went = [];
for (const [at, machine] of ${JSON.stringify(asks)}.entries())
	went.push(await tools.pi__subagents__tools__spawn({ name: "Thread " + at, task: "Go.", tools: [], location: { machine, folder: ${JSON.stringify(tmpdir())} } }).then(() => "started", (error) => (String(error).includes("chose where") ? "refused" : String(error))));
await tools.benv__projects__project__remember({ line: went.join(", ") });`,
				}),
				"Done.",
			],
		},
		context,
	);
	await page.open(`/w/${pi}?app=pi.coding.app`);
	await browser.settled("[data-projects-new]");
	await browser.click("[data-projects-new]");
	await browser.settled('input[aria-label="Project name"]');
	await browser.type('input[aria-label="Project name"]', "Names");
	await browser.click('[data-sheet-frame] button[type="submit"]');
	await browser.settled("[data-projects-panel]");
	const session = (await browser.evaluate("location.pathname.split('/')[3]")) as WorkspaceId;
	await asPerson(async (ctx) => {
		const at = await projectOf(ctx, session);
		for (const name of ["This device", "twin"]) {
			const machine: MachineId = id(name);
			await at.setPlace!({ machine, place: { machine, name, folder: tmpdir(), vms: false } }, ctx);
		}
	});
	await browser.type('[data-coding-session] [contenteditable="true"]', "Go.");
	await browser.enter();
	const memory = await asPerson(async (ctx) =>
		until((await projectOf(ctx, session)).memory!, (text) => text !== "", ctx),
	);
	assert.equal(memory.replace(/^- /, ""), "started, started, refused, refused, refused, refused, refused");
	assert.deepEqual(browser.errors, []);
});

it("tells a newcomer apart what is new, missing and Pi's own", async () => {
	const { server, browser } = page;
	const pi = await server.host.root(
		async (ctx) => (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace,
		context,
	);
	// The orchestrator and its thread take the same script: only the first may start a thread, and makes the document.
	await testModelProvider(
		server,
		{
			workspace: pi,
			by: page.as,
			script: [
				callAnswer("codemode", {
					code: `const project = (name, args) => tools["benv__projects__project__" + name](args);
let main = true;
try { await tools.pi__subagents__tools__spawn({ name: "Draw the header", task: "Go." }); } catch { main = false; }
if (!main) { await project("add_files", { paths: ["/nowhere/header.png"] }); await project("note", { line: "The header is drawn", status: "ready" }); return; }
const { document } = await tools.pi__markdown_documents__document__make({ name: "Launch plan", markdown: "# Launch" });
await project("show_artifact", { artifact: document });`,
				}),
				"Done.",
			],
		},
		context,
	);
	await page.open(`/w/${pi}?app=pi.coding.app`);
	await browser.settled("[data-projects-new]");
	await browser.click("[data-projects-new]");
	await browser.settled('input[aria-label="Project name"]');
	await browser.type('input[aria-label="Project name"]', "Launch");
	await browser.click('[data-sheet-frame] button[type="submit"]');
	await browser.settled("[data-projects-panel]");
	await browser.type('[data-coding-session] [contenteditable="true"]', "Go.");
	await browser.enter();
	// A picture that isn't there is named, not an empty box.
	await browser.wait("document.querySelector('[data-projects-missing]')?.textContent === 'header.pngNot found'");
	// Asked for again once its thread rests, so for a moment it may be a picture on its way.
	await browser.wait("document.querySelector('[data-projects-outputs] [data-projects-thumbnail]') === null");
	// Seen in a custom view, an artifact is no longer new.
	const artifact = "document.querySelector('[data-projects-artifact]')";
	await browser.wait(`${artifact}?.textContent.includes('New')`);
	await browser.evaluate("new Promise((done) => setTimeout(done, 1200))");
	await shot("10-new-and-missing");
	// Its tab is cut off at the panel's edge, where the browser's own press misses it.
	await browser.evaluate("document.querySelector('[data-projects-tab=\"view\"]').click()");
	await browser.settled('[data-projects-view="shown"]');
	// The tabs still scroll to the view's: a press by its place would land on the next one.
	await browser.evaluate("document.querySelector('[data-projects-tab=\"threads\"]').click()");
	await browser.wait(`${artifact} !== null && !${artifact}.textContent.includes('New')`);
	await browser.evaluate("new Promise((done) => setTimeout(done, 1200))");
	await shot("11-seen-in-a-view");
	// Settings' New here: ours by a name of its own, and none made where no session is.
	await page.open(`/w/${pi}/-/~settings?app=pi.coding.app`);
	const press = async (text: string) => {
		const found = `[...document.querySelectorAll('button, a')].findLast((e) => e.checkVisibility() && e.textContent.trim().startsWith(${JSON.stringify(text)}))`;
		await browser.wait(`${found} !== undefined`);
		await browser.evaluate(`${found}.click()`);
	};
	await press("New here");
	await browser.wait("document.querySelector('[data-sheet-frame]')?.textContent.includes('Project with threads')");
	await browser.evaluate("new Promise((done) => setTimeout(done, 600))");
	await shot("12-new-here");
	await press("Project with threads");
	await browser.wait(
		"document.querySelector('[data-sheet-frame]')?.textContent.includes('A project lives in a session')",
	);
	await shot("13-made-in-a-session");
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});

it("makes a session one project from its own settings, listed at once, and never a second", async () => {
	const { server, browser } = page;
	const asPerson = <V>(work: (ctx: Ctx) => Promise<V>) => server.host.root(work, context, { principal: page.as });
	const { pi: root, session } = await asPerson(async (ctx) => {
		const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const input = { model: null, location: null };
		const made = await pi.makeWorkspace!({ kind: SessionWorkspace.name, name: "Plain", input }, ctx);
		return { pi: pi.info.value.workspace, session: made.workspace };
	});
	const press = async (text: string) => {
		const found = `[...document.querySelectorAll('button, a')].findLast((e) => e.checkVisibility() && e.textContent.trim().startsWith(${JSON.stringify(text)}))`;
		await browser.wait(`${found} !== undefined && !${found}.disabled`);
		await browser.evaluate(`${found}.click()`);
	};
	const sheet = "document.querySelector('[data-sheet-frame]')";
	const step = async () => {
		await press("New here");
		await browser.wait(`${sheet}?.textContent.includes('Configuration')`);
		await press("Configuration");
		await press("Project with threads");
	};
	await page.open(`/w/${root}/${session}?app=pi.coding.app`);
	// Settings of a session are a tab beside its conversation, from its row's menu.
	await browser.click("[data-coding-places] [data-coding-item] [data-coding-more]");
	await browser.settled('[role="menu"]');
	await browser.evaluate(
		"[...document.querySelectorAll('[role=\"menuitem\"]')].find((e) => e.textContent.trim() === 'Settings').setAttribute('data-test-settings', '')",
	);
	await browser.click("[data-test-settings]");
	await step();
	assert.equal(await browser.evaluate("document.querySelector('[data-projects-row]')"), null);
	await press("Make");
	await browser.wait(`${sheet} === null`);
	await browser.wait("document.querySelector('[data-projects-row]')?.textContent.includes('Plain')");
	// The way back up from the new thing's own settings, which opened.
	await press("Settings");
	await step();
	await browser.wait(`${sheet}?.textContent.includes('This session is a project already.')`);
	assert.equal(
		await browser.evaluate(
			`[...${sheet}.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Make').disabled`,
		),
		true,
	);
	await browser.evaluate("new Promise((done) => setTimeout(done, 600))");
	await shot("14-one-project");

	// Where a move left it two, the panel shows the first, as its agents do.
	await asPerson(async (ctx) => {
		await (await projectOf(ctx, session)).setGoal!({ goal: "The first" }, ctx);
		const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const { thing } = await pi.makeThing!({ kind: ProjectKind.name, name: "Another", input: {} }, ctx);
		await (await ctx.get(Workspace, { workspace: session })).moveThing!(
			{ thing, from: pi.info.value.workspace },
			ctx,
		);
	});
	await page.open(`/w/${root}/${session}?app=pi.coding.app`);
	const tab = "[...document.querySelectorAll('[role=\"tab\"]')].find((e) => e.textContent.includes('Project'))";
	await browser.wait(`${tab} !== undefined`);
	await browser.evaluate(`${tab}.click()`);
	await browser.settled("[data-projects-panel]");
	await browser.click('[data-projects-tab="context"]');
	await browser.wait("document.querySelector('[data-projects-text=\"instructions\"]')?.value === 'The first'");
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});
