// The demo project the README's pictures show: Waymark, a made-up hiking map app, a few days before its 2.0. What the
// person writes, what the orchestrator and each thread do and say, and when: a step that says `until(sign)` waits for
// the shoot to give that sign, so every picture is taken in the same moment of the story. A thread at work takes a new
// script after such a wait: Pi counts only a finished one as news, and the list calls a thread without any quiet.
import { callAnswer } from "@earendil-works/pi-roam/v1/testing";
import type { Scripts } from "./models.ts";
import { BATTERY, RIDGE_LOOP } from "./scene/boards.ts";

export const PROJECT = "Waymark 2.0";
export const OTHER_PROJECTS = ["Trail data cleanup", "Printed guide"];
export const SECOND_MACHINE = "workshop";

export const ASK = {
	crash: "The app closes on older phones when a trail opens. Can you look into it?",
	release:
		"Great. 2.0 ships on the 20th. We still need offline maps, faster trail search and a landing page. Check battery on a long hike too.",
	dashboard: "Can I keep an eye on how far along each piece is?",
};

export const NAMES = {
	crash: "Fix the crash on older phones",
	search: "Make trail search faster",
	landing: "Design the landing page",
	battery: "Check battery on a long hike",
	offline: "Save maps for offline use",
};

export const INSTRUCTIONS = `Waymark is a map app for hikers. 2.0 ships on the 20th.
Keep pull requests small, one change each, and test them on the oldest phone we support.
Write for hikers, not for developers.`;

export const MEMORY = [
	"Android 9 is the oldest version we support. Test every change on it.",
	"Regions are saved per zoom level: whole countries didn't fit on small phones.",
	"The map's colours stay as they are in 2.0, because the printed guide uses them.",
	"Release notes give measured numbers, never adjectives.",
];

/** Files in the project's folder; the first two are pinned. */
export const FILES: Readonly<Record<string, string>> = {
	"voice-and-tone.md": "# Voice and tone\n\nShort sentences. Say what a hiker can do now.\n",
	"beta-feedback.csv": "date,phone,what\n2026-05-02,Pixel 3a,Lost the map in the valley\n",
	"release-checklist.md": "# Release checklist\n\n- [ ] Version number\n- [ ] Store texts\n",
	"map-styles/summer.json": "{}\n",
	"map-styles/winter.json": "{}\n",
};

export const PULLS = {
	crash: "https://github.com/benvinegar/waymark/pull/212",
};

/** What the scene needs to know of where it runs. */
export type Stage = {
	/** Where the signs, the pictures and the stand-in `gh` are. */
	readonly base: string;
	readonly dashboard: string;
	/** The second machine's id and where threads start on it; none: every thread runs here. */
	readonly second?: { readonly machine: string; readonly folder: string };
};

export function scripts({ base, dashboard, second }: Stage): Scripts {
	const project = `const project = Object.fromEntries(["note", "add_files", "show_artifact"].map((name) => [name, (args) => tools["benv__projects__project__" + name](args)]));`;
	const code = (body: string) =>
		callAnswer("codemode", {
			code: `${project}
const note = project.note;
const until = async (sign) => { for (;;) try { if ((await tools.bash({ command: "while [ ! -e ${base}/" + sign + " ]; do sleep 0.1; done" })).exitCode === 0) return; } catch {} };
${body}`,
		});
	const drawn = (name: string, items: readonly object[]) =>
		`{ const { board } = await tools.pi__canvas__board__make({ name: ${JSON.stringify(name)} }); await tools.pi__canvas__board__draw({ board, items: ${JSON.stringify(items)} }); }`;
	const there = second === undefined ? "" : `, location: ${JSON.stringify(second)}`;
	const start = (name: string, task: string, elsewhere = false) =>
		`await tools.pi__subagents__tools__spawn({ name: ${JSON.stringify(name)}, task: ${JSON.stringify(task)}${elsewhere ? there : ""} });`;
	return {
		main: [
			code(
				start(
					NAMES.crash,
					"Crash: the app closes on older phones when a trail opens. Find out why and fix it.",
					true,
				),
			),
			"A thread is on it, on the workshop machine, where the old phones are.",
			"It came from trails without height data. The fix is in pull request #212.",
			"A check failed on Android 9. The thread fixed that too, and all checks pass now.",
			code(
				[
					start(
						NAMES.search,
						"Trail search: it takes seconds on a slow connection. Find out what would make it instant.",
					),
					start(NAMES.landing, "Landing page: design the page for 2.0 and share pictures of it."),
					start(NAMES.battery, "Battery: measure an eight hour hike with 2.0 and compare it with 1.9.", true),
					start(NAMES.offline, "Offline maps: let people save a region and follow it without a connection."),
				].join("\n"),
			),
			"Four threads are on it. I’ll tell you when something needs you.",
			"Trail search needs a decision from you. It can be instant, but the app gets 18 MB larger.",
			code(
				`const { widget } = await tools.pi__html_widgets__widget__make({ name: "Progress", html: ${JSON.stringify(dashboard)} });
await project.show_artifact({ artifact: widget });`,
			),
			"Yes. I made you a dashboard, it’s in the Project panel under Progress.",
		],
		"Offline maps": [
			code(`await note({ line: "Reading how the map is drawn", steps: ["Read how the map is drawn", "Save a region on the phone", "Resume a broken download", "Test in airplane mode", "Open a pull request"], done: 0 });
await until("offline");`),
			code(`await note({ line: "Regions save. Now resuming downloads", done: 2 });
${drawn("Ridge loop", RIDGE_LOOP)}
await until("end");`),
			"Offline maps work.",
		],
		Crash: [
			code(`await note({ line: "Trying to repeat the crash", steps: ["Repeat the crash", "Fix it", "Test on the oldest phone", "Open a pull request"], done: 0 });
await until("crash");
await tools.bash({ command: "export PATH=${base}/bin:$PATH; gh pr create --fill" });
await note({ line: "The fix is in a pull request, checks are running", done: 4 });`),
			"The app closed when a trail had no height data. It now draws those trails flat. The fix is in pull request #212.",
			code(`await until("fixed"); await note({ line: "Trails without height data open again", status: "ready" });`),
			"The check failed because Android 9 rounds an empty height to zero. I handle that case now, added a test for it and pushed. All checks pass.",
		],
		"Trail search": [
			code(`await note({ line: "Measuring where the time goes", steps: ["Measure where the time goes", "Try an index on the phone", "Decide what ships", "Build it"], done: 0 });
await until("search"); await note({ line: "An index on the phone answers in 40 ms", done: 2 });
return await tools.pi__things__workspace__ask({ question: "Search is instant if the trail index ships with the app, which adds 18 MB. Ship it?", choices: ["Ship the index", "Keep searching online"] });`),
			"I need a decision: ship the index with the app, or keep searching online.",
		],
		"Landing page": [
			code(`await note({ line: "Sketching the header", steps: ["Sketch the header", "Try a night version", "Share pictures"], done: 0 });
await until("landing");`),
			code(`await project.add_files({ paths: ["${base}/landing-night.png", "${base}/landing-day.png"] });
await note({ line: "Two headers so far, day and night", done: 2 });
await until("landed"); await note({ line: "Two headers to choose from, day and night", status: "ready", done: 3 });`),
			"The landing page has two headers to choose from.",
		],
		Battery: [
			code(`await note({ line: "Hour 1 of 8", steps: ["Replay an eight hour hike", "Compare it with 1.9", "Write down the numbers"], done: 0 });
await until("offline");`),
			code(`await note({ line: "Hour 3 of 8, 81% left. 1.9 had 77% here" });
${drawn("Battery", BATTERY)}
await until("end");`),
			"The battery test is done.",
		],
	};
}
