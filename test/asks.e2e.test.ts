// What a thread asks, answered in the panel's list without opening the thread: in the real app, with real workers and
// scripted models. `PROJECTS_SHOTS=<folder>` keeps screenshots.
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, Workspace } from "@earendil-works/pi-roam/v1";
import { DESKTOP, type OpenedPage, openPage, owner, PHONE, person } from "@earendil-works/pi-roam/v1/testing";
import { knownConflicts } from "./card-conflicts.ts";
import { type Came, isBusy, openWorld, type World } from "./session-world.ts";

let w: World | undefined;
let page: OpenedPage | undefined;
afterEach(async () => {
	try {
		// The page checks its errors as it closes, and stops the server.
		await page?.close(context);
	} finally {
		page = undefined;
		await w?.close();
		w = undefined;
	}
});

const LONG =
	"The export can write the comments in three ways, and each has a price. Beside each line is the clearest to read but doubles the size of the file. At the end of each file keeps the code clean, but nobody finds them there. In a file of their own is easy to share, but it goes stale as soon as the code moves. Which one should people get when they choose nothing, and should the other two be offered at all in the first version?";
const PLACES = [
	"Beside each line",
	"At the end of each file",
	"In a file of their own",
	"Beside each line, short ones only",
	"At the end, with a link from each line",
	"In a file of their own, made anew each time",
	"Let people choose each time",
	"Leave comments out",
];

const HEARD = Array.from({ length: 20 }, () => "Good, noted.");
const ask = (question: string, choices?: readonly string[], why?: string) =>
	`await tools.pi__things__workspace__ask(${JSON.stringify({ question, ...(choices === undefined ? {} : { choices }), ...(why === undefined ? {} : { why }) })});`;

/** A project with a thread for each question's script, seen by its owner or `as` a viewer. */
async function asking(
	threads: Readonly<Record<string, { readonly asks: string; readonly after: readonly string[] }>>,
	options: {
		readonly viewport?: typeof DESKTOP;
		readonly dark?: boolean;
		readonly viewer?: boolean;
		readonly held?: number;
	} = {},
) {
	w = await openWorld(async (plugins) => {
		page = await openPage(
			{
				plugins,
				as:
					options.viewer === true
						? async (server, ctx) => {
								const pi = await server.host.root(
									async (root) =>
										(await root.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace,
									ctx,
								);
								return person(server, { name: "Noor", in: [pi], role: "viewer" }, ctx);
							}
						: owner,
				viewport: options.viewport ?? DESKTOP,
				colorScheme: options.dark === false ? "light" : "dark",
				ownServer: "each case builds its own copy",
				// A worker that stops right after a run may leave the thread's row at "Working" until its next start.
				idleMs: 60_000,
			},
			context,
		);
		return page.server;
	});
	const world = w;
	const opened = page!;
	const keys = Object.keys(threads);
	await world.start({
		main: [
			world.code(keys.map((name, index) => `await spawn(${JSON.stringify(name)}, "t${index}t: go");`).join("\n")),
			"Started.",
			...HEARD,
		],
		...Object.fromEntries(
			keys.map((name, index) => [
				`t${index}t`,
				[world.code(threads[name]!.asks), "I need an answer.", ...threads[name]!.after],
			]),
		),
	});
	await world.write("Let people export review comments");
	// `held` threads don't end their first run before the test says so.
	await world.reports(keys.length - (options.held ?? 0));
	await world.asked(1);
	await knownConflicts(opened.browser);
	await opened.open(world.path);
	const { browser } = opened;
	return { world, browser };
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const shot = async (name: string) => {
	const folder = process.env.PROJECTS_SHOTS;
	if (folder === undefined) return;
	await pause(600);
	// The scheme of the case, then the other.
	const { browser } = page!;
	const dark = await browser.evaluate<boolean>("matchMedia('(prefers-color-scheme: dark)').matches");
	for (const value of dark ? ["dark", "light", "dark"] : ["light", "dark", "light"]) {
		await browser.call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
		await pause(400);
		await browser.screenshot(`${folder}/${name}-${value}.png`);
	}
};
const ROW = (name: string) =>
	`[...document.querySelectorAll('[data-projects-group="needs"] [data-projects-thread]')].find((e) => e.textContent.includes(${JSON.stringify(name)}))?.parentElement`;
const FORM = "[data-projects-ask] form";
/** Marks the row of a thread that asks, so a selector finds what is in it. */
const inRow = async (name: string) => {
	await page!.browser.wait(`${ROW(name)}?.querySelector("form") != null`);
	await page!.browser.evaluate(
		`(() => { document.querySelector("[data-test]")?.removeAttribute("data-test"); ${ROW(name)}.setAttribute("data-test", ""); })()`,
	);
	return "[data-test]";
};

/** What came into a thread's run and its report, as the orchestrator reads them. */
const inAll = ({ came, text }: Came) => `${came ?? ""}\n${text}`;

it("answers a question from the list, and the orchestrator hears of what came of it", async () => {
	const { world, browser } = await asking({
		"Export review comments": {
			asks: ask("Should resolved comments be sent too?", ["Yes", "No"]),
			after: ["RESOLVED COMMENTS ARE SENT."],
		},
	});
	await inRow("Export review comments");
	assert.equal(
		await browser.evaluate("document.querySelectorAll('[data-projects-ask-more]').length"),
		0,
		"all of it shows",
	);
	assert.equal(
		await browser.evaluate(
			`document.querySelector('[data-test]').textContent.split("Should resolved comments").length - 1`,
		),
		1,
		"the question once",
	);
	await shot("1-short-question");
	// Nothing chosen, nothing sent.
	assert.equal(await browser.evaluate(`document.querySelector('${FORM} [type="submit"]').disabled`), true);
	await browser.click('[data-test] [data-coding-answer="Yes"]');
	await browser.click('[data-test] [type="submit"]');
	// Its row goes on in another group, and the answer is the one the thread shows.
	await browser.wait(`document.querySelector('[data-projects-group="needs"]') === null`);
	const [, report] = await world.reports(2);
	assert.match(
		inAll(report!),
		/A person answered its question "Should resolved comments be sent too\?" with "Yes"[\s\S]*RESOLVED COMMENTS ARE SENT\./,
	);
	// The report has its line in the conversation, as Pi's own have.
	await browser.wait(`document.querySelectorAll('[data-projects-report="answered"]').length === 2`);
	await browser.click("[data-projects-thread]");
	await browser.settled("[data-projects-thread-view]");
	await browser.wait(
		"document.querySelector('[data-projects-thread-view]').textContent.includes('RESOLVED COMMENTS ARE SENT.')",
	);
	await shot("2-the-thread-after-it");
});

it("cuts a long question and many choices, and reaches all of them by keyboard", async () => {
	const { world, browser } = await asking({
		"Export review comments": {
			asks: ask(LONG, PLACES, "I can build one of them today."),
			after: ["CHOSEN."],
		},
		"Check narrow terminals": { asks: ask("Which width?", ["80", "100"]), after: ["WIDTH CHOSEN."] },
	});
	const row = await inRow("Export review comments");
	await browser.settled(`${row} [data-projects-ask-more]`);
	const height = () => browser.evaluate<number>(`document.querySelector('${row} [data-projects-ask]').offsetHeight`);
	const cut = await height();
	assert.ok(cut < 420, `${cut}px`);
	assert.equal(
		await browser.evaluate(
			`(() => { const e = document.querySelector('${row} [type="submit"]').getBoundingClientRect(); return document.elementFromPoint(e.x + 4, e.y + 4)?.closest('button') !== null; })()`,
		),
		true,
		"the buttons are never cut",
	);
	await shot("3-long-question");
	// An answer waits until all of it was shown; a double press or Enter sends none either.
	const submit = `${row} [type="submit"]`;
	await browser.click(`${row} [data-coding-answer="${PLACES[0]}"]`);
	await browser.wait(`!document.querySelector('${submit}').disabled`);
	await browser.evaluate(`(() => { const e = document.querySelector('${submit}'); e.click(); e.click(); })()`);
	await browser.wait(
		`document.querySelector('${row} [role="status"]')?.textContent.startsWith("There is more to read")`,
	);
	assert.equal(await browser.evaluate("document.activeElement.hasAttribute('data-projects-ask-more')"), true);
	await shot("3b-more-to-read");
	await pause(300);
	assert.equal((await world.asked(2)).length, 2, "both still ask");
	await browser.click(`${row} [data-projects-ask-more]`);
	await browser.wait(`document.querySelector('${row} [data-projects-ask]').offsetHeight > ${cut + 40}`);
	assert.equal(await browser.evaluate(`document.querySelector('${row} [role="status"]') === null`), true);
	await shot("4-long-question-whole");
	await browser.click(`${row} [data-projects-ask-more]`);
	await browser.wait(`document.querySelector('${row} [data-projects-ask]').offsetHeight === ${cut}`);

	// The arrow keys go through the choices; at one that is cut off, all show.
	await browser.evaluate(`document.querySelector('${row} [data-coding-answer]').focus()`);
	for (let step = 1; step < PLACES.length; step++) await key("ArrowDown");
	await browser.wait(
		`document.querySelector('${row} [data-whole]') !== null || document.querySelector('${row} [data-projects-ask]').hasAttribute('data-whole')`,
	);
	assert.equal(await browser.evaluate("document.activeElement.dataset.codingAnswer"), PLACES.at(-1));
	await browser.wait(`!document.querySelector('${row} [type="submit"]').disabled`);
	await browser.evaluate(`document.querySelector('${row} [type="submit"]').focus()`);
	await key("Enter");
	await browser.wait(`${ROW("Export review comments")} === undefined`);
	// The focus stays with the thread, whose row is elsewhere now.
	await browser.wait(
		"document.activeElement?.closest('[data-projects-thread]')?.textContent.includes('Export review comments')",
	);
	const reports = await world.reports(3);
	assert.match(inAll(reports[2]!), /with "Leave comments out"[\s\S]*CHOSEN\./);
	assert.ok(await browser.evaluate(`${ROW("Check narrow terminals")} !== undefined`), "the other still asks");
});

const key = async (name: "ArrowDown" | "Enter") => {
	const codes = { ArrowDown: 40, Enter: 13 };
	const event = { key: name, code: name, windowsVirtualKeyCode: codes[name] };
	const text = name === "Enter" ? { text: "\r" } : {};
	await page!.browser.call("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...text });
	await page!.browser.call("Input.dispatchKeyEvent", { type: "keyUp", ...event });
	await pause(60);
};

it("lets a long question be declined at once, and answered once it was shown", async () => {
	const { browser } = await asking({
		"Export review comments": { asks: ask(LONG), after: ["DECLINED."] },
		"Check narrow terminals": { asks: ask(LONG), after: ["ANSWERED."] },
	});
	const row = await inRow("Check narrow terminals");
	await browser.settled(`${row} [data-projects-ask-more]`);
	await browser.type(`${row} textarea`, "Beside each line");
	await browser.click(`${row} [type="submit"]`);
	await browser.wait(`document.querySelector('${row} [role="status"]') !== null`);
	await browser.click(`${row} [data-projects-ask-more]`);
	// Shown once is enough, also when it is cut again.
	await browser.click(`${row} [data-projects-ask-more]`);
	await browser.click(`${row} [type="submit"]`);
	await browser.wait(`${ROW("Check narrow terminals")} === undefined`);
	const other = await inRow("Export review comments");
	// The form takes nothing while it reads the question again.
	const decline = `[...document.querySelectorAll('${other} form button')].find((e) => e.type === "button" && !e.disabled)`;
	await browser.wait(`${decline} !== undefined`);
	await browser.evaluate(`${decline}.setAttribute("data-decline", "")`);
	await browser.click("[data-decline]");
	await browser.wait(`${ROW("Export review comments")} === undefined`);
});

it("takes written answers, several questions at once, a decline and one taken back", async () => {
	const { world, browser } = await asking(
		{
			"Write the release notes": {
				asks: `${ask("Who reads them?")} ${ask("How long may they be?")} ${ask("Which version is it?")}`,
				after: ["WENT ON.", "WENT ON.", "WENT ON."],
			},
			"Create the clips": {
				asks: "const { request } = await ask('Vertical or wide?', ['Vertical', 'Wide']); await until('back'); await tools.pi__things__workspace__withdraw({ request });",
				after: ["WIDE, THEN."],
			},
		},
		{ held: 1 },
	);
	const row = await inRow("Write the release notes");
	const questions = () =>
		browser.evaluate<readonly string[]>(
			`[...document.querySelectorAll('${row} [data-projects-ask-words]')].map((e) => e.textContent)`,
		);
	assert.deepEqual(await questions(), ["Who reads them?", "How long may they be?"]);
	await shot("5-several-questions");
	await browser.click(`${row} [data-projects-asks-more]`);
	await browser.wait(`document.querySelectorAll('${row} [data-projects-ask] form').length === 3`);
	// Written in the first: another question's answer elsewhere doesn't take it away.
	const first = `${row} [data-projects-ask]:nth-of-type(1)`;
	await browser.type(`${first} textarea`, "People who skipped a version");
	const third = (await world.asked(3)).find(({ description }) => description === "Which version is it?")!;
	await world.answer(third, "0.9");
	await browser.wait(`document.querySelectorAll('${row} [data-projects-ask]').length === 2`);
	assert.equal(
		await browser.evaluate(`document.querySelector('${first} textarea').value`),
		"People who skipped a version",
	);
	await browser.click(`${first} [type="submit"]`);
	await browser.wait(`document.querySelectorAll('${row} [data-projects-ask]').length === 1`);
	assert.deepEqual(await questions(), ["How long may they be?"]);
	await browser.evaluate(
		`[...document.querySelectorAll('${row} form button')].find((e) => e.type === "button").setAttribute("data-decline", "")`,
	);
	await browser.click("[data-decline]");
	await browser.wait(`${ROW("Write the release notes")} === undefined`);
	// Taken back by the thread: gone by itself.
	assert.ok(await browser.evaluate(`${ROW("Create the clips")} !== undefined`));
	await world.go("back");
	await browser.wait(`${ROW("Create the clips")} === undefined`);
	await world.rests("Write the release notes", 2);
	const said = (await world.reports(3)).map(inAll).join("\n");
	for (const words of [
		/"Which version is it\?" with "0\.9"/,
		/"Who reads them\?" with "People who skipped a version"/,
		/A person declined its question "How long may they be\?"\./,
	])
		assert.match(said, words);
});

it("shows it on a phone, in the light", async () => {
	const { world, browser } = await asking(
		{
			"Export review comments": { asks: ask(LONG, PLACES), after: ["CHOSEN."] },
			"Create the clips": { asks: WORKS, after: [] },
			"Check narrow terminals": {
				asks: ask("Which width?", ["80 columns", "100 columns"]),
				after: ["WIDTH CHOSEN."],
			},
		},
		{ viewport: PHONE, dark: false, held: 1 },
	);
	await toPanel();
	const row = await inRow("Check narrow terminals");
	assert.equal(
		await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"),
		true,
		"nothing sticks out",
	);
	assert.equal(
		await browser.evaluate("document.activeElement.matches('input, textarea, [contenteditable]')"),
		false,
		"no keyboard comes up",
	);
	await pass(38);
	await browser.wait("document.querySelector('[data-projects-quiet]') !== null");
	await shot("6-phone");
	await browser.click(`${row} [data-coding-answer="100 columns"]`);
	await browser.click(`${row} [type="submit"]`);
	await browser.wait(`${ROW("Check narrow terminals")} === undefined`);
	const reports = await world.reports(3);
	assert.match(inAll(reports[2]!), /with "100 columns"[\s\S]*WIDTH CHOSEN\./);
});

/** A phone opens the panel behind the chat: its tab, once it is there. */
const toPanel = async () => {
	const { browser } = page!;
	const tab = `[...document.querySelectorAll('[role="tab"]')].find((e) => e.textContent.includes("Project"))`;
	await browser.wait(`${tab} !== undefined`);
	await browser.evaluate(`${tab}.click()`);
	await browser.settled('[data-projects-panel] [data-projects-group="needs"] [data-projects-thread]');
};

it("asks nothing of someone who may only read", async () => {
	const { browser } = await asking(
		{
			"Export review comments": { asks: ask("Should resolved comments be sent too?", ["Yes", "No"]), after: [] },
			"Create the clips": { asks: WORKS, after: [] },
		},
		{ viewer: true, held: 1 },
	);
	// Someone without a composer opens the panel themselves.
	await browser.wait(`[...document.querySelectorAll("button")].some((e) => e.ariaLabel?.startsWith("Add a view"))`);
	await browser.evaluate(
		`[...document.querySelectorAll("button")].find((e) => e.ariaLabel?.startsWith("Add a view")).click()`,
	);
	const item = `[...document.querySelectorAll('[role^="menuitem"], [role="option"]')].find((e) => e.textContent.trim() === "Project")`;
	await browser.wait(`${item} !== undefined`);
	await browser.evaluate(`${item}.click()`);
	await browser.settled('[data-projects-group="idle"] [data-projects-thread]');
	await pause(1000);
	assert.equal(await browser.evaluate("document.querySelector('[data-projects-ask]')"), null);
	assert.equal(await browser.evaluate(`document.querySelector('[data-projects-group="needs"]')`), null);
	await pass(38);
	await browser.settled("[data-projects-quiet]");
	assert.equal(
		await browser.evaluate("document.querySelector('[data-projects-stop]')"),
		null,
		"nor lets them stop it",
	);
});

/** Sets the page's clock on by `minutes`, as if the reader were back after that long. */
const pass = (minutes: number) =>
	page!.browser.evaluate(
		`(() => { const now = Date.now.bind(Date); Date.now = () => now() + ${minutes} * 60_000; document.dispatchEvent(new Event('visibilitychange')); })()`,
	);
const WORKS =
	'await tools.benv__projects__project__note({ line: "Rendering the second clip" }); await tools.bash({ command: "echo half > half.txt" }); await until("go");';

it("says how long a thread at work has been quiet, and stops it with one press", async () => {
	const { world, browser } = await asking(
		{
			"Create the clips": { asks: WORKS, after: [] },
			"Check narrow terminals": { asks: ask("Which width?"), after: [] },
		},
		{ held: 1 },
	);
	await browser.wait(`document.querySelector('[data-projects-group="working"]') !== null`);
	await pass(5);
	await pause(500);
	assert.equal(await browser.evaluate("document.querySelector('[data-projects-quiet]')"), null, "not quiet yet");
	await pass(33);
	await browser.settled('[data-projects-group="working"] [data-projects-quiet]');
	assert.match(await browser.text("[data-projects-quiet]"), /^Working, quiet for 38 min\s*Stop$/);
	assert.match(await browser.text("[data-projects-working]"), /Create the clips\s*· quiet for 38 min/);
	assert.match(
		await browser.text('[data-projects-group="working"]'),
		/Rendering the second clip/,
		"its own line stays",
	);
	await shot("7-quiet");
	// Its card says it too.
	const at = await browser.evaluate<{ x: number; y: number }>(
		"(() => { const r = document.querySelector('[data-projects-working] button').getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()",
	);
	await browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
	await browser.wait(
		"document.querySelector('[data-projects-thread-card] [data-projects-stand]')?.textContent.includes('Working, quiet for 38 min')",
	);
	await browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
	await browser.wait("document.querySelector('[data-projects-thread-card]') === null");
	// Two presses, one stop; no question in between.
	await browser.evaluate(
		"(() => { const stop = document.querySelector('[data-projects-stop]'); stop.click(); stop.click(); })()",
	);
	await browser.wait(`document.querySelector('[data-projects-group="working"]') === null`);
	assert.equal(await browser.evaluate("document.querySelector('[role=dialog], [role=alertdialog]')"), null);
	const reports = await world.reports(2);
	assert.equal(reports.length, 2);
	assert.deepEqual(
		reports.filter(({ name }) => name === "Create the clips").map(({ outcome }) => outcome),
		["stopped"],
	);
	const left = await world.view(await world.thread("Create the clips"), (view) => !isBusy(view), "it at rest");
	assert.ok(JSON.stringify(left.entries).includes("half.txt"), "what it did is there");
});

it("doesn't call a thread nobody heard of working for ever", async () => {
	const { world, browser } = await asking({ "Create the clips": { asks: ask("Which size?"), after: [] } });
	await world.unheard("Export review comments");
	await browser.wait(
		`document.querySelector('[data-projects-group="working"]')?.textContent.includes("Export review comments")`,
	);
	await pause(300);
	await pass(3);
	await browser.settled('[data-projects-group="idle"] [data-projects-quiet]');
	assert.match(await browser.text("[data-projects-quiet]"), /^No news since it started/);
	assert.equal(await browser.evaluate(`document.querySelector('[data-projects-group="working"]')`), null);
	await browser.wait("document.querySelector('[data-projects-working]') === null");
	assert.equal(
		await browser.evaluate("document.querySelector('[data-subagents-summary]')"),
		null,
		"nor does Pi's line",
	);
	await shot("8-no-news");
});
