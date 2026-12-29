// The threads' lines in a project's conversation, in the real app with real workers and scripted models: the
// orchestrator starts four threads one by one, each of which comes to stand differently (done and given more work, waiting for a
// person, failed, at work without steps), and the person follows them from the conversation.
// `PROJECTS_SHOTS=<folder>` keeps a screenshot of each step; `PROJECTS_WITH=<folder>,…` adds plugins (another look).
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type KindName, PI_WORKSPACE, Workspace } from "@earendil-works/pi-roam/v1";
import { callAnswer, DESKTOP, type OpenedPage, openPage, owner, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { knownConflicts } from "./card-conflicts.ts";
import { MODELS, modelsByTask } from "./models-by-task.ts";
import { pluginCopy } from "./plugin-copy.ts";

let base: string;
let copy: Awaited<ReturnType<typeof pluginCopy>>;
let page: OpenedPage;

beforeEach(async () => {
	base = await realpath(await mkdtemp(join(tmpdir(), "pi-projects-lines-")));
	copy = await pluginCopy();
	page = await openPage(
		{
			plugins: [
				copy.dir,
				...(process.env.PROJECTS_WITH?.split(",") ?? []),
				await modelsByTask(join(base, "models")),
			],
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
		await rm(base, { recursive: true, force: true });
	}
});

const NAMES = {
	clips: "Create the announcement clips",
	export: "Export review comments",
	narrow: "Check narrow terminals",
	notes: "Write the release notes for people who skipped a version",
};

/** A conversation's code: `until(sign)` holds it until the test gives the sign. */
const code = (body: string) =>
	callAnswer("codemode", {
		code: `const note = (args) => tools.benv__projects__project__note(args);
const until = (sign) => tools.bash({ command: "while [ ! -e ${base}/" + sign + " ]; do sleep 0.05; done" });
${body}`,
	});

const go = (...signs: string[]) => Promise.all(signs.map((sign) => writeFile(join(base, sign), "")));

/** Starts threads, each by its script's key and its name, in one script. */
const start = (threads: readonly (readonly [key: string, name: string])[]) =>
	code(`for (const [key, name] of ${JSON.stringify(threads)})
	await tools.pi__subagents__tools__spawn({ name, task: key + ": " + "Everything it needs to know. ".repeat(40) });`);

const scripts = (): Record<string, readonly string[]> => ({
	main: [
		...Object.entries(NAMES).map((thread) => start([thread])),
		"I started four threads: the clips, the export, narrow terminals and the release notes. I’ll tell you when there is something to look at.",
		"The check of narrow terminals stopped: the model is out of credit. The other three go on.",
		"The export needs a decision from you: should resolved comments be sent too?",
		code(
			`await tools.pi__subagents__tools__send({ to: ${JSON.stringify(NAMES.clips)}, message: "Make the second clip shorter." });`,
		),
		"The clips are ready. The second one runs long, so I asked for a shorter cut.",
		"The shorter clip and the release notes are both done.",
	],
	clips: [
		code(`await note({ line: "Drawing the first clip", steps: ["Pick the three moments", "Draw the clips", "Put music under them", "Check timing and loudness", "Share them for a look"], done: 1 });
await until("clips"); await note({ done: 2 });
await until("clips-end"); await note({ line: "Three clips are ready to watch", status: "ready", done: 5 });`),
		"Three clips are ready: topics, arcade and security alert.",
		code(`await note({ line: "Shortening the second clip", steps: ["Shorten the second clip", "Share it again"], done: 0 });
await until("all-end"); await note({ line: "The second clip is 12 seconds now", status: "ready", done: 2 });`),
		"The second clip is 12 seconds now.",
	],
	export: [
		code(`await note({ line: "Reading how comments are kept", steps: ["Read how comments are kept", "Write the export", "Test it on a real review"], done: 1 });
await until("ask");
return await tools.pi__things__workspace__ask({ question: "Should resolved comments be sent too?", choices: ["Yes", "No"] });`),
		"I need to know whether resolved comments are sent too.",
	],
	narrow: [
		code(`await note({ line: "Trying four widths", steps: ["Try four widths", "Fix what breaks"], done: 0 });
await until("fail");`),
		"fail",
	],
	notes: [
		code(`await until("notes"); await note({ line: "Collecting what changed since 0.5" });
await until("all-end");`),
		"The release notes are written.",
	],
});

const pause = (ms: number) => page.browser.evaluate(`new Promise((done) => setTimeout(done, ${ms}))`);
const shot = async (name: string) => {
	const folder = process.env.PROJECTS_SHOTS;
	if (folder === undefined) return;
	await pause(500);
	await page.browser.screenshot(`${folder}/${name}.png`);
};

const CARD = "document.querySelector('[data-projects-thread-card]')";
const lineOf = (name: string) => `[data-projects-line^="${name}"] button`;
/** The last line of a thread, by an attribute a selector finds. */
const mark = (name: string) =>
	page.browser.evaluate(
		`(() => { for (const e of document.querySelectorAll('[data-test]')) e.removeAttribute('data-test'); [...document.querySelectorAll(${JSON.stringify(lineOf(name))})].at(-1).setAttribute('data-test', ''); })()`,
	);
/** Moves the mouse onto what `selector` finds, or (none) off everything. */
const point = async (selector?: string) => {
	const at =
		selector === undefined
			? { x: 1, y: 1 }
			: await page.browser.evaluate<{ x: number; y: number }>(
					`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + 40, y: r.top + r.height / 2 }; })()`,
				);
	await page.browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
};
/** Points at the last line of thread `name` and answers its card's words once `says` holds; points away again. */
const card = async (name: string, says: string, picture?: string): Promise<string> => {
	await point();
	await mark(name);
	await page.browser.evaluate("document.querySelector('[data-test]').scrollIntoView({ block: 'center' })");
	// An answer just written still moves the lines.
	await pause(700);
	await point("[data-test]");
	await page.browser.wait(`${CARD}?.textContent.includes(${JSON.stringify(says)})`);
	// Open for good: it doesn't go while the pointer rests.
	await pause(900);
	assert.equal(await page.browser.evaluate(`${CARD} !== null && getComputedStyle(${CARD}).opacity`), "1");
	if (picture !== undefined) await shot(picture);
	const words = await page.browser.evaluate<string>(`${CARD}.textContent`);
	await point();
	await page.browser.wait(`${CARD} === null`);
	return words;
};
/** Waits until `card` is beside what `selector` finds: while it fills it lies over it, and what is in it still moves. */
const inPlace = (card: string, selector: string) =>
	page.browser.wait(
		`(() => { const [a, b] = [${card}, document.querySelector(${JSON.stringify(selector)})].map((e) => e?.getBoundingClientRect()); return a !== undefined && b !== undefined && (a.bottom <= b.top || a.top >= b.bottom); })()`,
	);
const lines = () =>
	page.browser.evaluate<readonly string[]>(
		"[...document.querySelectorAll('[data-projects-line]')].map((e) => e.dataset.projectsLine)",
	);
const answered = (count: number) =>
	page.browser.wait(`document.querySelectorAll('[data-transcript-answer="final"]').length >= ${count}`);

/** Pi's own workspace, with the scripted models in it. */
const withModels = (script = scripts()) =>
	page.server.host.root(
		async (ctx) => {
			const place = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
			const input = { script: [JSON.stringify(script)] };
			await place.makeThing!({ kind: `${MODELS}.faux` as KindName, name: "Faux", input }, ctx);
			return place.info.value.workspace;
		},
		context,
		{ principal: page.as },
	);

/** Makes a project and asks its orchestrator for `ask`. */
const begin = async (pi: string, name: string, ask: string) => {
	const { browser } = page;
	await page.open(`/w/${pi}?app=pi.coding.app`);
	await browser.settled("[data-projects-new]");
	await browser.click("[data-projects-new]");
	await browser.settled('input[aria-label="Project name"]');
	await browser.type('input[aria-label="Project name"]', name);
	await browser.click('[data-sheet-frame] button[type="submit"]');
	await browser.settled("[data-projects-panel]");
	await browser.type('[data-coding-session] [contenteditable="true"]', ask);
	await browser.enter();
};

it("shows in the conversation what went to threads and how each stands", async () => {
	const { server, browser } = page;
	const pi = await withModels();
	await begin(
		pi,
		"Hunk launch",
		"Make clips for the launch, export the review comments, check narrow terminals and write the release notes.",
	);

	// Four starts, a line each, over the reply; what works is named above the composer, not counted by Pi's chip.
	await answered(1);
	await browser.wait("document.querySelectorAll('[data-projects-line]').length === 4");
	assert.deepEqual(await lines(), Object.values(NAMES));
	assert.equal(
		await browser.evaluate("document.querySelector('[data-subagent-card]')"),
		null,
		"in place of Pi's card",
	);
	await browser.wait("document.querySelector('[data-projects-working=\"4\"]')?.checkVisibility()");
	assert.match(await browser.text("[data-projects-working-more]"), /2 more/);
	assert.doesNotMatch(
		await browser.evaluate(
			"getComputedStyle(document.querySelector('[data-projects-working-chip]')).backgroundColor",
		),
		/transparent|rgba|\//,
		"the conversation scrolls under it unseen",
	);
	assert.equal(await browser.evaluate("document.querySelector('[data-subagents-summary]')"), null);
	await shot("1-started");

	// Its steps as it gave them: one done, one now, three to come; no steps, nothing made up.
	const words = await card(NAMES.clips, "1 of 5 done", "2-card");
	assert.match(words, /Done: Pick the three moments.*Now: Draw the clips.*To come: Put music.*Working/);
	assert.doesNotMatch(words, /Drawing the first clip/, "the steps say it");
	assert.doesNotMatch(await card(NAMES.notes, "Working"), /Done|Now:|To come/);
	await go("notes", "clips");
	await card(NAMES.clips, "2 of 5 done");
	await card(NAMES.notes, "Collecting what changed since 0.5", "3-card-without-steps");

	// A failure and a question reach the conversation as lines over the replies they led to.
	await go("fail");
	await answered(2);
	await browser.wait("document.querySelector('[data-projects-report=\"failed\"]') !== null");
	assert.equal((await lines()).at(-1), NAMES.narrow);
	assert.match(await browser.text('[data-projects-report="failed"]'), / · failed$/);
	assert.match(await card(NAMES.narrow, "Failed", "4-card-failed"), /Try four widths/);
	await go("ask");
	await answered(3);
	assert.match(
		await card(NAMES.export, "Waiting on you", "5-card-needs-you"),
		/Should resolved comments be sent too\?/,
	);

	// A report, and more work for the same thread.
	await go("clips-end");
	await answered(4);
	assert.deepEqual((await lines()).slice(-2), [NAMES.clips, NAMES.clips]);
	assert.equal(
		await browser.evaluate(
			"[...document.querySelectorAll('[data-projects-report]')].some((e) => e.closest('[data-transcript-user]').querySelector('[data-transcript-agent-output]').checkVisibility())",
		),
		false,
		"the reply says it, the thread has it whole",
	);
	await card(NAMES.clips, "0 of 2 done");
	await shot("6-more-work");

	// The line above the composer has the same card.
	await point("[data-projects-working] button");
	await browser.wait(`${CARD}?.textContent.includes('0 of 2 done')`);
	await shot("6b-working-card");
	await point();
	await browser.wait(`${CARD} === null`);

	// The keyboard's focus shows the card, Escape closes it, and a press opens the thread in the panel.
	await mark(NAMES.clips);
	await browser.evaluate("document.querySelector('[data-test]').focus({ focusVisible: true })");
	await browser.wait(`${CARD}?.textContent.includes('0 of 2 done')`);
	assert.equal(await browser.evaluate("document.activeElement.hasAttribute('data-test')"), true, "the focus stays");
	await browser.evaluate(
		"document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
	);
	await browser.wait(`${CARD} === null`);
	await browser.click("[data-test]");
	await browser.settled("[data-projects-thread-view] [contenteditable='true']");
	assert.match(await browser.text("[data-projects-thread-view] h2"), /Create the announcement clips/);
	await shot("7-opened");

	// All there again after a reload, light too.
	const before = await lines();
	await browser.colorScheme("light");
	await browser.reload();
	await browser.wait(`document.querySelectorAll('[data-projects-line]').length === ${before.length}`);
	assert.deepEqual(await lines(), before);
	await browser.wait("document.querySelector('[data-projects-working=\"2\"]')?.checkVisibility()");
	await card(NAMES.clips, "0 of 2 done", "8-light");

	// A narrow window, the panel beside the conversation.
	await browser.size({ ...DESKTOP, width: 800 });
	await card(NAMES.clips, "0 of 2 done", "8b-narrow");
	assert.equal(
		await browser.evaluate(
			"(() => { const line = document.querySelector('[data-projects-working]'); return line.scrollWidth <= line.clientWidth && line.textContent.includes('+1 more'); })()",
		),
		true,
		"one name and a number where two don't fit",
	);

	// A phone: nothing wider than the screen, and a tap shows what pointing does, with a way in.
	await browser.size(PHONE);
	await browser.wait("document.querySelector('[data-projects-working=\"2\"]') !== null");
	await browser.evaluate(
		"[...document.querySelectorAll('[role=\"tab\"]')].find((e) => e.textContent.includes('Chat')).click()",
	);
	await browser.settled("[data-projects-working] button");
	await mark(NAMES.clips);
	await browser.evaluate("document.querySelector('[data-test]').scrollIntoView({ block: 'center' })");
	await shot("9-phone");
	await browser.click("[data-test]");
	await browser.wait(`${CARD}?.querySelector('[data-projects-open-thread]')?.checkVisibility()`);
	await browser.wait(`${CARD}.textContent.includes('0 of 2 done')`);
	await inPlace(CARD, "[data-test]");
	await shot("10-phone-card");
	assert.equal(
		await browser.evaluate(
			`${CARD}.getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth`,
		),
		true,
	);
	await browser.click("[data-projects-open-thread]");
	await browser.settled("[data-projects-thread-view] [contenteditable='true']");
	await browser.size(DESKTOP);

	// Two reports at once; at rest Pi's own line is back.
	await go("all-end");
	await browser.wait("document.querySelector('[data-projects-working]') === null");
	await browser.wait("document.querySelector('[data-subagents-summary]') !== null");
	await browser.wait("document.body.textContent.includes('are both done')");
	await shot("11-at-rest");
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});

it("shows threads that got work together as one line, whose card lists them", async () => {
	const { server, browser } = page;
	const names = Array.from({ length: 12 }, (_, at) => `Part ${at + 1} of the guide`);
	const LINE = "[data-projects-threads-link='12']";
	const LIST = "document.querySelector('[data-projects-threads-card]')";
	const rows = () =>
		browser.evaluate<readonly string[]>(`[...${LIST}.querySelectorAll('li')].map((e) => e.textContent)`);
	const pi = await withModels({
		main: [
			start(names.map((name, at) => [at === 0 ? "first" : "rest", name])),
			"All twelve parts are under way.",
			code(`await tools.pi__subagents__tools__send({ to: ${JSON.stringify(names[0])}, message: "Shorter." });
await tools.pi__subagents__tools__send({ to: ${JSON.stringify(names[1])}, message: "Longer." });
await tools.pi__subagents__tools__stop({ name: ${JSON.stringify(names[2])}, archive: true });`),
			"Two parts go on.",
		],
		first: [
			code(`await note({ line: "Reading the old guide" }); await until("first");`),
			"Done.",
			code(`await until("end");`),
			"Done.",
		],
		rest: [code(`await until("end");`), "Done."],
	});
	await begin(pi, "Guide", "Write the guide, all twelve parts at once.");
	await answered(1);
	await browser.settled(LINE);
	assert.match(await browser.text(LINE), /12 threads.*Part 1 of the guide, …$/);
	assert.deepEqual(await lines(), [], "no line for each");
	assert.equal(
		await browser.evaluate(
			"[...document.querySelectorAll('[data-transcript-shown]')].every((e) => e.getClientRects().length === 0)",
		),
		true,
		"nor room for one",
	);
	await shot("13-group");

	// Pointing at it lists them as they were started, a dozen in a card that scrolls.
	await point(LINE);
	await browser.wait(`${LIST}?.textContent.includes('Reading the old guide')`);
	await pause(900);
	const listed = await rows();
	assert.equal(listed.length, 12);
	assert.match(listed[0]!, /^Part 1 of the guideWorkingReading the old guide$/);
	assert.match(listed[11]!, /^Part 12 of the guideWorking$/);
	assert.equal(await browser.evaluate(`${LIST}.scrollHeight > ${LIST}.clientHeight`), true);
	await shot("14-group-card");
	await point();
	await browser.wait(`${LIST} === null`);

	// The keyboard: the line shows the card, a press goes into it, Escape comes back.
	const key = async (name: string) => {
		const text = name === "Enter" ? { text: "\r" } : {};
		const code = { Enter: 13, Tab: 9, Escape: 27 }[name];
		const press = { key: name, code: name, windowsVirtualKeyCode: code };
		await browser.call("Input.dispatchKeyEvent", { type: "keyDown", ...press, ...text });
		await browser.call("Input.dispatchKeyEvent", { type: "keyUp", ...press });
	};
	const focused = (selector: string) => `document.activeElement.matches(${JSON.stringify(selector)})`;
	const onRow = (at: number) =>
		`document.activeElement === ${LIST}?.querySelectorAll('[data-projects-threads-item]')[${at}]`;
	await browser.evaluate(`document.querySelector(${JSON.stringify(LINE)}).focus({ focusVisible: true })`);
	await browser.wait(`${LIST}?.querySelector('li') !== null && ${LIST} !== null`);
	assert.equal(await browser.evaluate(focused(LINE)), true, "the focus stays");
	await key("Enter");
	await browser.wait(onRow(0));
	await key("Tab");
	await browser.wait(onRow(1));
	await key("Escape");
	await browser.wait(`${LIST} === null && ${focused(LINE)}`);

	// More work for two, together, and one resolved: each line's card says how its threads stand now.
	await go("first");
	await browser.settled("[data-projects-threads-link='2']");
	assert.match(
		await browser.text("[data-projects-threads-link='2']"),
		/2 threads.*Part 1 of the guide, Part 2 of the guide$/,
	);
	await answered(2);
	await pause(700);
	await browser.evaluate(`document.querySelector(${JSON.stringify(LINE)}).scrollIntoView({ block: 'center' })`);
	await pause(300);
	await point(LINE);
	await browser.wait(`${LIST}?.querySelectorAll('li')[2]?.textContent === 'Part 3 of the guideResolved'`);
	await point();
	await browser.wait(`${LIST} === null`);

	// The same after a reload. A click keeps the card, and a press on a thread opens it.
	await browser.reload();
	await browser.settled(LINE);
	assert.deepEqual(await lines(), [names[0]], "the report's");
	await browser.click(LINE);
	await browser.wait(`${LIST}?.querySelectorAll('li').length === 12`);
	await point();
	await pause(600);
	await browser.click(`${"[data-projects-threads-card]"} li:nth-child(2) button`);
	await browser.settled("[data-projects-thread-view] [contenteditable='true']");
	assert.match(await browser.text("[data-projects-thread-view] h2"), /Part 2 of the guide/);
	await browser.wait(`${LIST} === null`);

	// A phone: a tap shows the card, within the screen; another closes it.
	await browser.size(PHONE);
	await browser.evaluate(
		"[...document.querySelectorAll('[role=\"tab\"]')].find((e) => e.textContent.includes('Chat')).click()",
	);
	await browser.settled(LINE);
	await browser.click(LINE);
	await browser.wait(`${LIST}?.querySelectorAll('li').length === 12`);
	await inPlace(LIST, LINE);
	await shot("15-group-phone");
	assert.equal(
		await browser.evaluate(
			`(() => { const card = ${LIST}.getBoundingClientRect(); return card.left >= 0 && card.right <= innerWidth && card.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth; })()`,
		),
		true,
	);
	await browser.click(LINE);
	await browser.wait(`${LIST} === null`);
	await go("end");
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});

it("leaves a session that is no project as Pi draws it", async () => {
	const { server, browser } = page;
	const pi = await withModels({
		...scripts(),
		main: [start(Object.entries(NAMES)), "Four subagents are on it.", "One is done."],
	});
	await page.open(`/w/${pi}?app=pi.coding.app`);
	await browser.settled('[contenteditable="true"]');
	await browser.type('[contenteditable="true"]', "Start four subagents.");
	await browser.enter();
	await answered(2);
	await browser.wait("document.querySelectorAll('[data-subagent-card]').length === 4");
	await browser.wait("document.querySelector('[data-transcript-sender=\"subagent\"]')?.checkVisibility()");
	await browser.wait("document.querySelector('[data-subagents-summary]')?.checkVisibility()");
	assert.deepEqual(await lines(), []);
	await shot("12-no-project");
	assert.deepEqual(browser.errors, []);
	assert.deepEqual(server.errors, []);
});
