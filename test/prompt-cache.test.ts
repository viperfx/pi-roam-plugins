// The project's changes never cost an agent its provider's prompt cache: whatever other agents and people change, what an
// agent was sent before stays byte for byte, and the change comes after it. With real workers and threads, scripted
// models, and pi-ai's own code for what goes to a provider.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { type Message, renderSystemMessageUpdate } from "@earendil-works/pi-roam/v1/worker";
import { ChangesEntry } from "../contract.ts";
import { openWorld, type World } from "./session-world.ts";
import { cached, partsOf, WIRES } from "./wire.ts";

let w: World;
beforeEach(async () => {
	w = await openWorld();
});
afterEach(async () => {
	const errors = w?.errors ?? [];
	await w?.close();
	assert.deepEqual(errors, []);
});

/** The changes, each by the orchestrator: a script's code. */
const CHANGES = {
	remember: 'await tools.benv__projects__project__remember({ line: "Export clips as MP4" });',
	edit: 'await tools.benv__projects__project__edit_memory({ old: "Titles are red", new: "Titles are blue" });',
	file: 'await tools.benv__projects__project__add_files({ paths: ["/films/brief.md"] });',
	thread: 'await spawn("Another", "other: go");',
};
const NAMES = Object.keys(CHANGES) as (keyof typeof CHANGES)[];

/** What a project knows after a while. */
const KNOWN = Array.from({ length: 20 }, (_, index) => `- Scene ${index + 1} is cut and has its sound`).join("\n");

/** What the agent was told after its prompt, in the order it came: messages, and sections sent again. */
const later = (messages: readonly Message[]) =>
	messages
		.slice(1)
		.map((message) =>
			message.role === "system"
				? renderSystemMessageUpdate(message)
				: message.role !== "assistant"
					? JSON.stringify(message.content)
					: "",
		)
		.join("\n");

/** Every request of each conversation begins with all of the one before it, as each provider is sent them. */
async function staysCached(conversations: Readonly<Record<string, readonly (readonly Message[])[]>>) {
	for (const [name, requests] of Object.entries(conversations))
		for (const wire of WIRES) {
			let before = await partsOf(wire, requests[0]!);
			for (const [index, request] of requests.entries()) {
				if (index === 0) continue;
				const now = await partsOf(wire, request);
				assert.deepEqual(
					now.slice(0, before.length),
					before,
					`${name}, request ${index + 1}, ${JSON.stringify(wire)}`,
				);
				assert.ok(cached(before, now).fresh < 25_000);
				before = now;
			}
		}
}

it("keeps what every provider has cached while the project changes, and tells each agent what is new", async () => {
	await w.start({
		main: [
			w.code('await spawn("Clips", "clips: go");'),
			"Started.",
			...NAMES.flatMap((name) => [
				w.code(`${CHANGES[name]} await sign("${name}-made"); await until("${name}-seen");`),
				`Did ${name}.`,
			]),
			...Array.from({ length: 9 }, () => "Heard."),
		],
		clips: [
			w.code('await until("go"); return "A long story. ".repeat(1_500);'),
			...NAMES.map((name) => w.code(`await until("${name}");`)),
			w.code("return 1;"),
			"Cut.",
		],
		other: [w.code('await until("never");')],
	});
	await w.tickHere();
	await w.withProject(async (project, ctx) => {
		await project.setMemory!({ memory: `- Titles are red\n- Clips last ten seconds\n${KNOWN}`, was: "" }, ctx);
	});
	await w.write("Make a film");
	await w.thread("Clips");
	await w.go("go");
	const sent = async (key: string, count: number) => {
		for (;;) {
			const requests = await w.requests(key).catch(() => []);
			if (requests.length >= count) return requests;
			await new Promise((done) => setTimeout(done, 50));
		}
	};
	await sent("clips", 2);
	for (const [index, name] of NAMES.entries()) {
		await w.write(`Now ${name}`);
		await w.signed(`${name}-made`);
		// The change reaches the worker's copy of the project a moment after the script made it.
		if (name === "thread") await w.thread("Another");
		await new Promise((done) => setTimeout(done, 700));
		await w.go(`${name}-seen`);
		await sent("main", 4 + 2 * index);
		await w.go(name);
		await sent("clips", 3 + index);
	}
	await w.rests("Clips", 1);

	const clips = await w.requests("clips");
	const main = await w.requests("main");
	await staysCached({ clips, main });

	const told = later(clips.at(-1)!);
	assert.match(told, /New in the shared memory, notes by agents[^:]*:\\n\| - Export clips as MP4/);
	assert.match(
		told,
		/Taken out of the shared memory[^:]*:[^:]*:\\n\| - NO LONGER IN THE MEMORY: Titles are red\\nNew in the shared memory, notes by agents[^:]*:\\n\| - Titles are blue/,
	);
	assert.match(told, /Added to the project's files:\\n- \/films\/brief\.md \(on This device\)/);
	assert.doesNotMatch(told, /Open threads now/, "only the orchestrator starts threads");
	assert.equal(told.split("Clips last ten seconds").length, 1, "only what changed");
	assert.match(
		later(main.at(-1)!),
		/Open threads now: [^:]+: 1 open thread\.[\s\S]*Open threads now: [^:]+: 2 open threads\./,
	);

	// A thread that starts now has it all in its prompt, and nothing to catch up on.
	const [other] = await w.requests("other");
	const [first] = other!;
	assert.ok(first?.role === "system");
	assert.match(
		first.sections!.project!,
		/\| - Titles are blue\n\| - Clips last ten seconds\n[\s\S]*\n\| - Export clips as MP4/,
	);
	assert.doesNotMatch(first.sections!.project!, /Titles are red/);
	assert.doesNotMatch(later(other!), /The project changed/);
});

it("keeps it through a person's words in a thread, new instructions, pins and a busier machine", async () => {
	await w.start({
		main: [
			w.code('await spawn("Clips", "clips: go");'),
			"Started.",
			"Heard of the first cut.",
			...Array.from({ length: 20 }, () => "Heard."),
		],
		clips: ["CUT.", "BLUE.", w.code("return 1;"), "RED.", "DONE."],
	});
	await w.tickHere();
	await w.write("Make a film");
	await w.reports(1);
	await w.withProject((it, ctx) => it.setGoal!({ goal: "Ask before every push." }, ctx));
	await w.write("Make it blue", "Clips");
	assert.match((await w.reports(2))[1]!.came!, /Make it blue/);
	const pinned = { kind: "file", file: { machine: await w.here(), path: "/films/brief.md" } } as never;
	await w.withProject((it, ctx) => it.setPin!({ pin: pinned, pinned: true }, ctx));
	await w.write("Make it red", "Clips");
	await w.reports(3);
	await w.withProject((it, ctx) => it.setPin!({ pin: pinned, pinned: false }, ctx));
	await w.write("Now what?", "Clips");
	await w.reports(4);
	await w.write("Well?");
	await w.upTo(6);
	const [clips, main] = [await w.requests("clips"), await w.requests("main")];
	await staysCached({ clips, main });
	for (const told of [later(clips.at(-1)!), later(main.at(-1)!)]) {
		assert.match(told, /They now read:\\nAsk before every push\./);
		assert.match(told, /Pinned in the project\.[^\\]*\\n- \/films\/brief\.md/);
		assert.match(told, /No longer pinned in the project:\\n- \/films\/brief\.md/);
	}
	// Pi 1.12 sends a page no entry without a `model`, an empty one at least.
	const { entries } = await w.view(undefined, () => true, "the conversation");
	const news = entries.filter(({ kind }) => kind === ChangesEntry.kind);
	assert.ok(news.length > 0 && news.every(({ model }) => Array.isArray(model)));
	assert.match(later(main.at(-1)!), /ran without you asking[\s\S]*Make it blue/);
});
