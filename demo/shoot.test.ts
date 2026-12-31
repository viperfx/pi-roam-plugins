// Takes the README's pictures: the plugin in the real app, in a browser, with real workers and scripted models, playing
// the made-up project of `scene.ts`. Each picture is written at twice its size. See `demo/README.md`.
//
// Run it with `demo/shoot.sh`.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { Browser, type OpenedPage, openPage, owner, type Viewport } from "@earendil-works/pi-roam/v1/testing";
import { ProjectKind } from "../contract.ts";
import { knownConflicts } from "../test/card-conflicts.ts";
import { pluginCopy } from "../test/plugin-copy.ts";
import { demoModels, MODELS, pieces } from "./models.ts";
import * as scene from "./scene.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "docs", "images");
const WINDOW: Viewport = { width: 1120, height: 850, phone: false };
const PANEL = 410;
/** The narrowest Pi Roam makes its sidebar. */
const SIDEBAR = 240;
/** For pictures of the panel alone. */
const WIDE: Viewport = { width: 1400, height: 850, phone: false };
const LINE = 'document.querySelectorAll("[data-transcript-answer=\\"final\\"]").length';
const run = promisify(execFile);

/** Maya is signed in; `gh pr create` prints the crash's pull request; `gh pr view` what the shoot last wrote of one. */
const GH = `#!/bin/sh
if [ "$1" = api ]; then echo maya; exit; fi
if [ "$2" = create ]; then echo "${scene.PULLS.crash}"; exit; fi
cat "$(dirname "$0")/../pull-\${3##*/}.json"
`;

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

const CRASH = { state: "OPEN", author: { login: "maya" }, title: "Open trails without height data" };

/** What both stories need: a page on a server with the scripted models, and the ways to drive and picture it. */
async function stage(plugins: readonly string[], base: string) {
	const page: OpenedPage = await openPage(
		{
			plugins: [...plugins, await demoModels(join(base, "models"))],
			as: owner,
			viewport: WINDOW,
			colorScheme: "dark",
			ownServer: "the demo's own",
		},
		context,
	);
	const { browser, server } = page;
	await knownConflicts(browser);
	// A step that never comes says which, instead of holding the shoot for ever.
	for (const name of ["click", "settled", "type"] as const) {
		const act = browser[name].bind(browser) as (...args: string[]) => Promise<void>;
		browser[name] = (...args: string[]) =>
			Promise.race([act(...args), pause(40_000).then(() => Promise.reject(new Error(`${name} ${args[0]}`)))]);
	}
	const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
	/** Waits until `expression` holds in the page, or says after a while that it never did. */
	const wait = (expression: string) => {
		const late = pause(40_000).then(() => Promise.reject(new Error(`never came: ${expression}`)));
		return Promise.race([browser.wait(expression), late]);
	};
	/** Sizes the page, twice as sharp. */
	const size = async (viewport: Viewport) => {
		await browser.size(viewport);
		const { width, height, phone } = viewport;
		await browser.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: phone });
	};
	/** Writes picture `name` in a thin frame; `clip` in the page's own pixels, else the whole window. */
	const shot = async (name: string, clip?: Box, width?: number) => {
		await pause(700);
		await write(name, [await capture(clip)], width);
	};
	/** Writes captures, side by side in one frame, as picture `name`, at least `width` wide. */
	const write = async (name: string, captures: readonly string[], width?: number) =>
		writeFile(join(OUT, `${name}.png`), await framed(captures, width));
	const capture = async (clip?: Box): Promise<string> => {
		const whole = await browser.evaluate<Box>("({ x: 0, y: 0, width: innerWidth, height: innerHeight })");
		const { data } = (await browser.call("Page.captureScreenshot", {
			format: "png",
			clip: { ...(clip ?? whole), scale: 1 },
		})) as { readonly data: string };
		return data;
	};
	const framer = await Browser.start();
	/**
	 * Captures with round corners and a hairline round them, see-through outside: they sit on GitHub's page, light or dark.
	 * Markdown can't give a picture a width, so a small one is made `width` wide with see-through space to its right.
	 */
	const framed = async (pictures: readonly string[], width = 0): Promise<Buffer> => {
		const line = "#3d444d";
		const clip = await framer.evaluate<Box>(`(async () => {
			document.body.style.cssText = "margin:0;background:transparent";
			document.body.innerHTML = '<main style="display:inline-block;min-width:${width}px"><div style="display:inline-flex;gap:2px;background:${line};border:2px solid ${line};border-radius:20px;overflow:hidden">${'<img style="display:block">'.repeat(pictures.length)}</div></main>';
			const all = ${JSON.stringify(pictures)};
			await Promise.all([...document.querySelectorAll("img")].map((e, at) => { e.src = "data:image/png;base64," + all[at]; return e.decode(); }));
			const { width, height } = document.querySelector("main").getBoundingClientRect();
			return { x: 0, y: 0, width, height };
		})()`);
		await framer.size({ width: Math.ceil(clip.width), height: Math.ceil(clip.height), phone: false });
		await framer.call("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
		const shown = (await framer.call("Page.captureScreenshot", {
			format: "png",
			clip: { ...clip, scale: 1 },
		})) as { readonly data: string };
		return Buffer.from(shown.data, "base64");
	};
	/** A box round everything the selectors match, `around` wider on each side. */
	const boxOf = async (around: number, ...selectors: string[]): Promise<Box> =>
		browser.evaluate(`(() => {
			const all = ${JSON.stringify(selectors)}.flatMap((one) => [...document.querySelectorAll(one)]).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
			const x = Math.max(0, Math.min(...all.map((r) => r.left)) - ${around}), y = Math.max(0, Math.min(...all.map((r) => r.top)) - ${around});
			return { x, y, width: Math.min(innerWidth, Math.max(...all.map((r) => r.right)) + ${around}) - x, height: Math.min(innerHeight, Math.max(...all.map((r) => r.bottom)) + ${around}) - y };
		})()`);
	/** Moves the mouse onto what `selector` finds first that says `text`; without one, off everything. */
	const point = async (selector?: string, text = "") => {
		const at =
			selector === undefined
				? { x: 2, y: 2 }
				: await browser.evaluate<{ x: number; y: number }>(
						`(() => { const r = [...document.querySelectorAll(${JSON.stringify(selector)})].findLast((e) => e.textContent.includes(${JSON.stringify(text)})).getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 }; })()`,
					);
		await browser.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
		await pause(900);
	};
	/** Lets `minutes` pass on the demo's clock (libfaketime's file, when `DEMO_CLOCK` names one). */
	let passed = 0;
	const later = async (minutes: number) => {
		passed += minutes;
		if (process.env.DEMO_CLOCK === undefined) return;
		await writeFile(process.env.DEMO_CLOCK, `+${passed}m`);
		// Every process reads the clock's file once a second.
		await pause(3000);
	};
	const go = (sign: string) => writeFile(join(base, sign), "");
	const answered = async (count: number) => {
		await wait(`${LINE} >= ${count}`);
		await pause(1200);
	};
	const say = async (text: string) => {
		await browser.type('[data-coding-session] [contenteditable="true"], [contenteditable="true"]', text);
		await browser.enter();
	};
	/** Runs `body` as the person, in the server. */
	const asPerson = <T>(body: Parameters<typeof server.host.root<T>>[0]) =>
		server.host.root(body, context, { principal: page.as });
	const pi = await asPerson(
		async (ctx) => (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace,
	);
	const withScripts = (scripts: ReturnType<typeof scene.scripts>) =>
		asPerson(async (ctx) => {
			const place = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
			await place.makeThing!(
				{ kind: `${MODELS}.faux` as KindName, name: "Demo", input: { script: pieces(scripts) } },
				ctx,
			);
		});
	return {
		page,
		browser,
		server,
		pause,
		wait,
		size,
		shot,
		write,
		boxOf,
		point,
		later,
		capture,
		go,
		answered,
		say,
		asPerson,
		pi,
		withScripts,
	};
}

/** The pictures the landing page's thread shares. */
async function landingPictures(base: string): Promise<void> {
	const html = await readFile(join(HERE, "scene", "landing.html"), "utf8");
	const browser = await Browser.start();
	await browser.size({ width: 960, height: 640, phone: false });
	for (const name of ["day", "night"]) {
		await browser.open(
			`data:text/html;base64,${Buffer.from(html.replace("<body>", `<body class="${name}">`)).toString("base64")}`,
		);
		await browser.screenshot(join(base, `landing-${name}.png`));
	}
	await browser.close();
}

async function folder(): Promise<string> {
	const base = await realpath(await mkdtemp(join(tmpdir(), "waymark-")));
	await mkdir(join(base, "bin"));
	await writeFile(join(base, "bin", "gh"), GH);
	await chmod(join(base, "bin", "gh"), 0o755);
	await mkdir(OUT, { recursive: true });
	return base;
}

const pull = (base: string, number: number, state: object) =>
	writeFile(join(base, `pull-${number}.json`), JSON.stringify({ isDraft: false, ...state }));

it("plays the project", { timeout: 600_000 }, async () => {
	const base = await folder();
	process.env.PATH = `${join(base, "bin")}${delimiter}${process.env.PATH}`;
	process.env.BENV_PROJECTS_WATCH_MS = "2000";
	await landingPictures(base);
	const copy = await pluginCopy();
	const s = await stage([copy.dir], base);
	const { browser, server, shot, write, capture, boxOf, point, later, go, answered, say, pause, wait } = s;
	const second = join(homedir(), "waymark");
	await mkdir(second, { recursive: true });
	try {
		// The second machine is this one over SSH.
		const keys = (await run("ssh-keyscan", ["-T", "5", "127.0.0.1"])).stdout
			.split("\n")
			.filter((line) => line !== "" && !line.startsWith("#"))
			.map((line) => line.split(" ").slice(1, 3).join(" "));
		await s.asPerson(async (ctx) => {
			const place = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
			const input = { address: { host: "127.0.0.1" }, hostKeys: keys, signIn: { kind: "system" } };
			await place.makeThing!({ kind: "pi.ssh.host" as KindName, name: scene.SECOND_MACHINE, input }, ctx);
		});
		const known = await s.asPerson(async (ctx) => {
			const { machines } = await ctx.get(Machines, { workspace: s.pi });
			return (await until(machines, (list) => list.rows.length >= 2, ctx)).rows;
		});
		const workshop = known.find(({ name }) => name === scene.SECOND_MACHINE)!.machine;
		await s.withScripts(
			scene.scripts({
				base,
				dashboard: await readFile(join(HERE, "scene", "dashboard.html"), "utf8"),
				second: { machine: workshop, folder: second },
			}),
		);
		await s.size(WINDOW);
		await s.page.open(`/w/${s.pi}?app=pi.coding.app`);
		for (const name of [...scene.OTHER_PROJECTS, scene.PROJECT]) {
			await browser.settled("[data-projects-new]");
			await browser.click("[data-projects-new]");
			await browser.settled('input[aria-label="Project name"]');
			await browser.type('input[aria-label="Project name"]', name);
			await browser.click('[data-sheet-frame] button[type="submit"]');
			await browser.settled("[data-projects-panel]");
			await wait(`document.querySelector('[data-coding-session]')?.textContent.includes(${JSON.stringify(name)})`);
			await pause(600);
		}
		await browser.settled("[data-projects-starters] button");
		const session = (await browser.evaluate("location.pathname.split('/')[3]")) as WorkspaceId;
		await s.asPerson(async (ctx) => {
			const things = await ctx.get(ThingsList, { workspace: session, kind: ProjectKind.name, from: "" });
			const { rows } = await until(things.list, (list) => list.rows.length > 0, ctx);
			const project = await ctx.get(ProjectKind.contract, {
				workspace: session,
				thing: idOf(ProjectKind, rows[0]!)!,
			});
			await project.setGoal!({ goal: scene.INSTRUCTIONS }, ctx);
			for (const line of scene.MEMORY) {
				const was = project.memory!.value;
				await project.setMemory!({ was, memory: `${was}${was === "" ? "" : "\n"}- ${line}` }, ctx);
			}
			const own = server.home;
			await mkdir(join(own, "waymark"), { recursive: true });
			for (const [name, text] of Object.entries(scene.FILES)) {
				await mkdir(dirname(join(own, name)), { recursive: true });
				await writeFile(join(own, name), text);
			}
			for (const { machine, name } of known) {
				const there = name === scene.SECOND_MACHINE;
				await project.setPlace!(
					{ machine, place: { machine, name, folder: there ? second : join(own, "waymark"), vms: there } },
					ctx,
				);
				if (!there)
					for (const file of Object.keys(scene.FILES).slice(0, 2))
						await project.setPin!(
							{ pin: { kind: "file", file: { machine, path: join(own, file) } }, pinned: true },
							ctx,
						);
			}
		});

		const panel = "[data-projects-panel]";
		const toTab = async (tab: string) => {
			await browser.click(`[data-projects-tab="${tab}"]`);
			await pause(1500);
		};
		// A slim sidebar, and room for the panel's tabs.
		await browser.drag("[data-coding-splitter]", SIDEBAR, 400);
		await browser.drag("[data-pane-divider]", WINDOW.width - PANEL, 400);
		/** The newest artifact first in sight: one added scrolls the others there on. */
		const fromTheStart = async () => {
			await browser.evaluate(
				`document.querySelectorAll('[data-projects-panel] *').forEach((e) => { if (e.scrollLeft > 0) e.scrollLeft = 0; })`,
			);
			await pause(800);
		};
		await later(3);
		await say(scene.ASK.crash);
		await answered(1);
		await pull(base, 212, { ...CRASH, headRefOid: "4be19c07d2", statusCheckRollup: [{ conclusion: "FAILURE" }] });
		await wait("document.querySelector('[data-projects-panel]')?.textContent.includes('Trying to repeat')");
		await later(12);
		await go("crash");
		await answered(2);
		// The failed check reaches the thread by itself; it answers there.
		await wait("document.querySelector('[data-projects-group=\"working\"]')?.textContent.includes('older phones')");
		await pause(2000);
		await later(6);
		await pull(base, 212, { ...CRASH, headRefOid: "a07c55e1f3", statusCheckRollup: [{ conclusion: "SUCCESS" }] });
		await go("fixed");
		await wait("document.querySelector('[data-projects-group=\"ready\"]')?.textContent.includes('older phones')");
		// The orchestrator hears of that run too, and says so.
		await answered(3);
		await later(8);
		await say(scene.ASK.release);
		await answered(4);
		await wait("document.querySelectorAll('[data-projects-group=\"working\"] [data-projects-thread]').length === 4");
		await pause(1500);
		await later(9);
		await go("offline");
		await go("landing");
		await wait("document.querySelectorAll('[data-projects-artifact]').length === 2");
		await later(6);
		await go("search");
		await answered(5);
		await wait("document.querySelector('[data-projects-group=\"needs\"] [data-projects-thread]') !== null");
		await pause(1500);
		await later(2);
		// Tall enough for the question with its answers and every thread under it.
		await s.size({ ...WINDOW, height: 955 });
		await browser.reload();
		await browser.settled("[data-projects-thread]");
		await wait(
			"document.querySelectorAll('[data-projects-outputs] [data-projects-thumbnail=\"drawn\"]').length === 2",
		);
		await pause(6000);
		await browser.evaluate("document.activeElement.blur()");
		await fromTheStart();
		await shot("hero");
		const open = async (name: string) => {
			await browser.evaluate(
				`[...document.querySelectorAll('[data-projects-thread]')].find((e) => e.textContent.includes(${JSON.stringify(name)})).click()`,
			);
			await browser.settled("[data-projects-thread-view] [contenteditable='true']");
			await pause(1500);
		};
		const back = async () => {
			await browser.click('[data-projects-thread-view] [aria-label="Back to threads"]');
			await browser.settled("[data-projects-thread]");
		};
		// What works where, beside the machines it may work on.
		const half = async (tab: string, from: string) => {
			await toTab(tab);
			await pause(900);
			const { x, width } = await boxOf(0, panel);
			const { y } = await boxOf(tab === "threads" ? 14 : 4, from);
			return capture({ x, y, width, height: 432 });
		};
		await write("machines", [
			await half("threads", '[data-projects-group="ready"]'),
			await half("machines", "[data-projects-tabs]"),
		]);
		await toTab("threads");
		await s.size(WINDOW);
		await say(scene.ASK.dashboard);
		await answered(6);
		await fromTheStart();
		// The threads started together, one line of the conversation, and what pointing at it shows: from the request on.
		const request = "[data-test-request]";
		await browser.evaluate(`(() => {
			const asked = [...document.querySelectorAll("[data-transcript-user]")].find((e) => e.textContent.includes("2.0 ships"));
			asked.setAttribute("data-test-request", "");
			asked.scrollIntoView({ block: "start" });
		})()`);
		await pause(800);
		await point("[data-projects-threads-link]");
		const from = await boxOf(0, request);
		// The person's next message shows under the card: they went on.
		await browser.evaluate(
			`[...document.querySelectorAll("[data-transcript-user]")].at(-1).setAttribute("data-test-next", "")`,
		);
		const next = await boxOf(14, "[data-test-next]");
		await shot(
			"card",
			{
				x: SIDEBAR + 2,
				y: from.y,
				width: WINDOW.width - PANEL - SIDEBAR - 4,
				height: next.y + next.height - from.y,
			},
			1500,
		);
		await point();
		// The panel alone, wide enough to read in a page of text.
		await s.size(WIDE);
		await browser.drag("[data-pane-divider]", WIDE.width - 660, 300);
		await pause(1200);
		const inPanel = async (name: string, height: number) => {
			const { x, y, width } = await boxOf(0, `${panel}, [data-projects-thread-view]`);
			await shot(name, { x: x + 2, y, width: width - 2, height });
		};
		// Asked and answered in the list, between the panel's tabs and the threads that go on.
		await fromTheStart();
		await inPanel("question", 580);
		await open(scene.NAMES.crash);
		await inPanel("checks", 664);
		await back();
		await toTab("context");
		await inPanel("context", 680);
		await toTab("view");
		await pause(1500);
		await inPanel("dashboard", 412);
		assert.deepEqual(server.errors, []);
	} catch (error) {
		const last = join(tmpdir(), "waymark-failed.png");
		await browser.screenshot(last).catch(() => undefined);
		console.log(`What the page showed then: ${last}`);
		throw error;
	} finally {
		await go("end");
		await s.page.close(context);
		await copy.remove();
		await rm(base, { recursive: true, force: true });
	}
});
