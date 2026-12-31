// On which machines a project's threads start before a person changed its ticks: only on the project's own. The second
// machine is this one over SSH, so what needs one that answers runs only where `ssh 127.0.0.1` works without a password.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { callAnswer, DESKTOP, type OpenedPage, openPage, owner } from "@earendil-works/pi-roam/v1/testing";
import { ProjectKind } from "../contract.ts";
import { knownConflicts } from "./card-conflicts.ts";
import { MODELS, modelsByTask } from "./models-by-task.ts";
import { pluginCopy } from "./plugin-copy.ts";

const run = (command: string, ...args: string[]) =>
	execFileSync(command, args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });

/** This machine's SSH host keys, where it lets itself in; none elsewhere. */
const KEYS = (() => {
	try {
		run("ssh", "-o", "BatchMode=yes", "127.0.0.1", "true");
		return run("ssh-keyscan", "-T", "5", "127.0.0.1")
			.split("\n")
			.filter((line) => line !== "" && !line.startsWith("#"))
			.map((line) => line.split(" ").slice(1, 3).join(" "));
	} catch {
		return undefined;
	}
})();
const SSH = { skip: KEYS === undefined && "needs `ssh 127.0.0.1` without a password" };

let base: string;
let copy: Awaited<ReturnType<typeof pluginCopy>>;
let page: OpenedPage;
beforeEach(async () => {
	base = await realpath(await mkdtemp(join(tmpdir(), "pi-projects-machines-")));
	copy = await pluginCopy();
	page = await openPage(
		{
			plugins: [copy.dir, await modelsByTask(join(base, "models"))],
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

type Ctx = Parameters<Parameters<OpenedPage["server"]["host"]["root"]>[0]>[0];
const asPerson = <V>(work: (ctx: Ctx) => Promise<V>) => page.server.host.root(work, context, { principal: page.as });

/** Adds a second machine, which answers where `KEYS` are real; the ids of both. */
const machines = () =>
	asPerson(async (ctx) => {
		const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const unreached = Buffer.concat([
			Buffer.from([0, 0, 0, 11]),
			Buffer.from("ssh-ed25519"),
			Buffer.from([0, 0, 0, 32]),
			Buffer.alloc(32, 7),
		]);
		const input = {
			address: { host: "127.0.0.1" },
			hostKeys: KEYS ?? [`ssh-ed25519 ${unreached.toString("base64")}`],
			signIn: { kind: "system" },
		};
		await pi.makeThing!({ kind: "pi.ssh.host" as KindName, name: "workshop", input }, ctx);
		const list = await ctx.get(Machines, { workspace: pi.info.value.workspace });
		const { rows } = await until(list.machines, (all) => all.rows.length === 2, ctx);
		const id = (name: string) => rows.find((row) => row.name === name)!.machine;
		return { pi: pi.info.value.workspace, device: id("This device"), workshop: id("workshop") };
	});

/** The scripts' own words: `tried` says how each spawn at `machine` went, `keep` puts a line where the test reads it. */
const code = (body: string) =>
	callAnswer("codemode", {
		code: `const keep = (line) => tools.benv__projects__project__remember({ line });
const tried = async (machine) => {
	const name = "At " + (machine ?? "home") + Math.random();
	try {
		await tools.pi__subagents__tools__spawn({ name, task: "quiet: Wait.", ...(machine === undefined ? {} : { location: { machine, folder: ${JSON.stringify(base)} } }) });
	} catch (error) {
		const why = String(error);
		return why.includes("only on its own machine") && why.includes("Machines tab") ? "refused" : why.includes("isn't in Pi") && why.includes("Machines tab") ? "gone" : why;
	}
	await tools.pi__subagents__tools__stop({ name, archive: true });
	return "started";
};
const outcome = (call) => call.then(() => "done", (error) => (String(error).includes("Machines tab") ? "refused" : String(error)));
const change = (name, args) => outcome(tools.pi__subagents__tools__update({ name, ...args }));
const goTo = (location) => outcome(tools.pi__sessions__session__configure({ location }));
const at = (machine) => ({ machine, folder: ${JSON.stringify(base)} });
${body}`,
	});

const begin = async (pi: WorkspaceId, scripts: Record<string, readonly string[]>): Promise<WorkspaceId> => {
	const { browser } = page;
	await asPerson(async (ctx) => {
		const place = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		const input = { script: [JSON.stringify({ quiet: ["Fine."], ...scripts })] };
		await place.makeThing!({ kind: `${MODELS}.faux` as KindName, name: "Faux", input }, ctx);
	});
	await page.open(`/w/${pi}?app=pi.coding.app`);
	await browser.settled("[data-projects-new]");
	await browser.click("[data-projects-new]");
	await browser.settled('input[aria-label="Project name"]');
	await browser.type('input[aria-label="Project name"]', "Untouched");
	await browser.click('[data-sheet-frame] button[type="submit"]');
	await browser.settled("[data-projects-panel]");
	return (await browser.evaluate("location.pathname.split('/')[3]")) as WorkspaceId;
};
const say = async (text: string) => {
	await page.browser.type('[data-coding-session] [contenteditable="true"]', text);
	await page.browser.enter();
};
async function projectOf(ctx: Ctx, session: WorkspaceId) {
	const things = await ctx.get(ThingsList, { workspace: session, kind: ProjectKind.name, from: "" });
	const { rows } = await until(things.list, (list) => list.rows.length > 0, ctx);
	return ctx.get(ProjectKind.contract, { workspace: session, thing: idOf(ProjectKind, rows[0]!)! });
}
/** What the scripts kept, once it has `count` lines. */
const kept = (session: WorkspaceId, count: number) =>
	asPerson(async (ctx) => {
		const lines = (text: string) => text.split("\n").filter((line) => line !== "");
		const { memory } = await projectOf(ctx, session);
		return lines(await until(memory!, (text) => lines(text).length >= count, ctx)).map((line) =>
			line.replace(/^- /, ""),
		);
	});

it("starts an untouched project's threads on its own machine only", async () => {
	const { pi, device, workshop } = await machines();
	const session = await begin(pi, {
		main: [
			code(
				`for (const machine of [undefined, "This device", ${JSON.stringify(device)}, "workshop", ${JSON.stringify(workshop)}, "nowhere"]) await keep(await tried(machine));`,
			),
			"Done.",
		],
	});
	await say("Go.");
	assert.deepEqual(await kept(session, 6), ["started", "started", "started", "refused", "refused", "refused"]);
	assert.deepEqual(page.browser.errors, []);
});

it("follows a project whose own machine is another, and says so once that is gone from Pi", SSH, async () => {
	const { pi, workshop } = await machines();
	const tries = `for (const machine of [undefined, "workshop", "This device"]) await keep(await tried(machine));`;
	const session = await begin(pi, {
		main: [
			code(
				`await tools.pi__sessions__session__configure({ location: { machine: "workshop", folder: ${JSON.stringify(base)} } }); ${tries}`,
			),
			"Done.",
			code(tries),
			"Done again.",
		],
	});
	await say("Go.");
	assert.deepEqual(await kept(session, 3), ["started", "started", "refused"]);
	await page.browser.click('[data-projects-tab="machines"]');
	await page.browser.wait(
		"document.querySelector('[data-projects-place=\"workshop\"] [role=\"checkbox\"]')?.getAttribute('aria-checked') === 'true'",
	);
	await asPerson(async (ctx) => {
		const place = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		await place.removeThing!({ thing: workshop }, ctx);
	});
	await page.browser.wait("document.querySelector('[data-projects-place=\"workshop\"]') === null");
	await say("Go on.");
	assert.deepEqual((await kept(session, 6)).slice(3), ["started", "gone", "gone"]);
	assert.deepEqual(page.browser.errors, []);
});

it("keeps the last ticked machine that is in Pi, whatever ticked ones were removed", async () => {
	const { pi, device, workshop } = await machines();
	const session = await begin(pi, {});
	const { browser } = page;
	await asPerson(async (ctx) => {
		const project = await projectOf(ctx, session);
		for (const [machine, name] of [
			[device, "This device"],
			[workshop, "workshop"],
		] as const)
			await project.setPlace!({ machine, place: { machine, name, folder: base, vms: false } }, ctx);
	});
	await browser.click('[data-projects-tab="machines"]');
	const box = (name: string) => `document.querySelector('[data-projects-place="${name}"] [role="checkbox"]')`;
	const off = (name: string) => `(${box(name)}?.disabled || ${box(name)}?.getAttribute('aria-disabled') === 'true')`;
	await browser.wait(`${box("workshop")} !== null && ${box("This device")} !== null && !${off("This device")}`);
	await asPerson(async (ctx) => {
		const place = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
		await place.removeThing!({ thing: workshop }, ctx);
	});
	await browser.wait(`${box("workshop")}?.closest('li').textContent.includes('Removed from Pi')`);
	assert.equal(await browser.evaluate(off("This device")), true, "threads need it");
	// The removed one can go, and the other stays the last.
	await browser.click('[data-projects-place="workshop"] [role="checkbox"]');
	await browser.wait(`${box("workshop")} === null`);
	assert.equal(await browser.evaluate(off("This device")), true);
	assert.deepEqual(browser.errors, []);
});

it("lets a thread go on where it runs, whatever is ticked now", SSH, async () => {
	const { pi, device, workshop } = await machines();
	const made = (name: string) =>
		callAnswer("codemode", {
			code: `await tools.benv__projects__project__add_files({ paths: [${JSON.stringify(join(base, name))}] });`,
		});
	const session = await begin(pi, {
		main: [
			code(
				`await tools.pi__subagents__tools__spawn({ name: "Far", task: "far: Go.", location: { machine: "workshop", folder: ${JSON.stringify(base)} } });`,
			),
			"Started.",
			"Heard.",
			code(
				`await tools.pi__subagents__tools__send({ to: "Far", message: "Go on." }); await keep(await tried("workshop"));`,
			),
			"Sent.",
			"Heard again.",
		],
		far: [made("first.txt"), "One.", made("second.txt"), "Two."],
	});
	await Promise.all(["first.txt", "second.txt"].map((name) => writeFile(join(base, name), name)));
	const tick = (on: boolean) =>
		asPerson(async (ctx) => {
			const project = await projectOf(ctx, session);
			for (const [machine, name] of [
				[device, "This device"],
				[workshop, "workshop"],
			] as const)
				await project.setPlace!(
					{ machine, ...(on ? { place: { machine, name, folder: base, vms: false } } : {}) },
					ctx,
				);
		});
	const added = (count: number) =>
		asPerson(async (ctx) => until((await projectOf(ctx, session)).files!, (files) => files.length === count, ctx));
	await tick(true);
	await say("Go.");
	assert.deepEqual(
		(await added(1)).map(({ machine }) => machine),
		[workshop],
	);
	await page.browser.wait("document.querySelector('[data-coding-session]').textContent.includes('Heard.')");
	await tick(false);
	await say("Go on.");
	assert.deepEqual(await kept(session, 1), ["refused"]);
	assert.deepEqual(
		(await added(2)).map(({ machine }) => machine),
		[workshop, workshop],
		"still on the workshop",
	);
	assert.deepEqual(page.browser.errors, []);
});

it("lets no agent move a thread to a machine that isn't ticked", async () => {
	const { pi, device, workshop } = await machines();
	const [here, there] = [device, workshop].map((id) => JSON.stringify(id));
	const session = await begin(pi, {
		main: [
			code(`await tools.pi__subagents__tools__spawn({ name: "Stay", task: "stay: Try to leave." });`),
			"Started.",
			code(`await keep("other: " + (await Promise.all(["workshop", ${there}, "nowhere"].map((machine) => change("Stay", { location: at(machine) })))).join());
await keep("own: " + [await change("Stay", { location: at("This device") }), await change("Stay", { location: at(${here}) }), await change("Stay", { location: { folder: ${JSON.stringify(base)} } }), await change("Stay", { location: null })].join());
await keep("else: " + [await change("Stay", { model: null }), await change("Stay", { tools: null })].join());
await keep("fork: " + (await outcome(tools.pi__subagents__tools__spawn({ name: "Fork", task: "quiet: Go.", context: "fork", location: at("workshop") }))));
await keep("along: " + [await goTo(at("workshop")), await goTo(at("This device"))].join());`),
			"Tried.",
		],
		stay: [
			code(`await keep("itself: " + [await goTo(at("workshop")), await goTo(at("This device"))].join());`),
			"Here.",
		],
	});
	await say("Go.");
	assert.deepEqual(await kept(session, 6), [
		"itself: refused,done",
		"other: refused,refused,refused",
		"own: done,done,done,done",
		"else: done,done",
		"fork: refused",
		"along: refused,done",
	]);
	assert.deepEqual(page.browser.errors, []);
});

it("moves a thread between ticked machines, and back only where the project's own is one", SSH, async () => {
	const { pi, device, workshop } = await machines();
	const session = await begin(pi, {
		main: [
			code(
				`await tools.pi__subagents__tools__spawn({ name: "Far", task: "busy: Go." }); await keep("ticked: " + [await change("Far", { location: at("workshop") }), await change("Far", { location: null }), await change("Far", { location: at(${JSON.stringify(workshop)}) })].join());`,
			),
			"Moved.",
			code(
				`await keep("device: " + [await change("Far", { location: null }), await change("Far", { location: at("This device") }), await change("Far", { location: at("workshop") })].join());`,
			),
			"Tried.",
			code(
				`await keep("workshop: " + [await change("Far", { location: at("workshop") }), await change("Far", { tools: null })].join());
await tools.pi__subagents__tools__stop({ name: "Far", archive: true });
await tools.pi__subagents__tools__send({ to: "Far", message: "Go on." });
await keep("restored: " + (await tools.pi__subagents__tools__list({})).agents.map(({ name, location }) => name + " " + (location.machine === ${JSON.stringify(workshop)})).join());
await keep("home: " + (await change("Far", { location: at("This device") })));`,
			),
			"Done.",
		],
		// At work until it is stopped, so that no report of its comes between.
		busy: [code(`await tools.bash({ command: "sleep 300" });`), "Fine."],
	});
	const tick = (...ticked: readonly string[]) =>
		asPerson(async (ctx) => {
			const project = await projectOf(ctx, session);
			for (const [machine, name] of [
				[device, "This device"],
				[workshop, "workshop"],
			] as const)
				await project.setPlace!(
					{ machine, ...(ticked.includes(name) ? { place: { machine, name, folder: base, vms: false } } : {}) },
					ctx,
				);
		});
	const heard = (text: string) =>
		page.browser.wait(
			`document.querySelector('[data-coding-session]').textContent.includes(${JSON.stringify(text)})`,
		);
	await tick("This device", "workshop");
	await say("Go.");
	assert.deepEqual(await kept(session, 1), ["ticked: done,done,done"]);
	await heard("Moved.");
	// Only the other one ticked: the project's own place is no way back.
	await tick("workshop");
	await say("Back.");
	assert.equal((await kept(session, 2))[1], "device: refused,refused,done");
	await heard("Tried.");
	// Where it runs isn't ticked any more: it stays, changes and comes back there.
	await tick("This device");
	await say("On.");
	assert.deepEqual((await kept(session, 5)).slice(2), ["workshop: done,done", "restored: Far true", "home: done"]);
	assert.deepEqual(page.browser.errors, []);
});
