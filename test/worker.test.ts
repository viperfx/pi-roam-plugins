// A project's agents on a real worker with a faux model: the orchestrator gets its prompt with the goal, and a
// conversation's note reaches the project.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	PI_WORKSPACE,
	ThingsList,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	owner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { type ProjectId, ProjectKind } from "../contract.ts";
import { pluginCopy } from "./plugin-copy.ts";

let t: TestServer;
let h: TestHarness;
let copy: Awaited<ReturnType<typeof pluginCopy>>;
beforeEach(async () => {
	copy = await pluginCopy();
	t = await testServer({ plugins: [copy.dir, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [copy.dir], settings: "agent thing" }, context);
});
afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
		await copy?.remove();
	}
});

const script = (code: string) => fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" });

it("tells the orchestrator its role and goal, and takes a note", async () => {
	const principal = await owner(t, context);
	const asOwner = <V>(work: Parameters<typeof t.host.root<V>>[0]) => t.host.root(work, context, { principal });
	const thing = await asOwner(async (ctx) => {
		const here = await ctx.get(Workspace, { workspace: h.workspace });
		return (await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx)).thing;
	});
	await asOwner(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: h.workspace, kind: ProjectKind.name, from: "" });
		const row = (await until(list.list, ({ rows }) => rows.length > 0, within("the row", ctx))).rows[0]!;
		const project = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: idOf(ProjectKind, row)! });
		await project.setGoal!({ goal: "Make five films" }, ctx);
	});
	await h.held(thing, ({ ref }) => (ref as { goal?: { value: string } }).goal?.value === "Make five films", context);
	h.respond([fauxAssistantMessage([fauxText("Hello.")])]);
	await h.ask("Hi", context);
	const section = h.sections().get("project") ?? "";
	assert.match(section, /you are its orchestrator/);
	assert.match(section, /Make five films/);
	assert.match(section, /until the person ticks that machine in the project's Machines tab/);

	// The test worker has no subagents plugin, so the note is the main conversation's own.
	h.respond([
		script('return await tools.benv__projects__project__note({ line: "First cut is ready" });'),
		fauxAssistantMessage([fauxText("Noted.")]),
	]);
	assert.equal((await h.ask("Note it.", context)).status, "done");
	await asOwner(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: h.workspace, kind: ProjectKind.name, from: "" });
		const row = (await until(list.list, ({ rows }) => rows.length > 0, within("the row", ctx))).rows[0]!;
		const project = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: idOf(ProjectKind, row)! });
		const notes = await until(project.notes!, (all) => Object.keys(all).length > 0, within("the note", ctx));
		assert.deepEqual(
			Object.values(notes).map(({ line }) => line),
			["First cut is ready"],
		);
	});

	// Steps, then how many are done, each alone: the line stays.
	h.respond([
		script(
			'const note = tools.benv__projects__project__note; const refused = await note({ status: "ready" }).then(() => "", String); await note({ steps: ["Cut it", "Share it"] }); await note({ done: 1 }); return refused;',
		),
		fauxAssistantMessage([fauxText("Noted.")]),
	]);
	assert.equal((await h.ask("Plan it.", context)).status, "done");
	await asOwner(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: h.workspace, kind: ProjectKind.name, from: "" });
		const row = (await until(list.list, ({ rows }) => rows.length > 0, within("the row", ctx))).rows[0]!;
		const project = await ctx.get(ProjectKind.contract, { workspace: h.workspace, thing: idOf(ProjectKind, row)! });
		const plans = await until(project.plans!, (all) => Object.values(all)[0]?.done === 1, within("the plan", ctx));
		assert.deepEqual(Object.values(plans), [{ steps: ["Cut it", "Share it"], done: 1 }]);
		assert.equal(Object.values(project.notes!.value)[0]?.line, "First cut is ready");
	});
	assert.deepEqual(h.errors, []);
});

it("works with a session's first project where it has two, and with none from above it", async () => {
	const principal = await owner(t, context);
	const asOwner = <V>(work: Parameters<typeof t.host.root<V>>[0]) => t.host.root(work, context, { principal });
	const make = (workspace: string, name: string, goal: string) =>
		asOwner(async (ctx) => {
			const place = await ctx.get(Workspace, { workspace: workspace as WorkspaceId });
			const { thing } = await place.makeThing!({ kind: ProjectKind.name, name, input: {} }, ctx);
			const at = place.info.value.workspace;
			await (await ctx.get(ProjectKind.contract, { workspace: at, thing: thing as ProjectId })).setGoal!(
				{ goal },
				ctx,
			);
			return thing;
		});
	const section = async () => {
		h.respond([fauxAssistantMessage([fauxText("Hello.")])]);
		await h.ask("Hi", context);
		return h.sections().get("project") ?? "";
	};
	const goalIs = (goal: string) => (held: { readonly ref: object }) =>
		(held.ref as { goal?: { value: string } }).goal?.value === goal;
	// One living in Pi reaches every session below, and makes none of them a project.
	const stray = await make(PI_WORKSPACE, "Stray", "Stray goal");
	await h.held(stray, goalIs("Stray goal"), context);
	assert.equal(await section(), "");
	await asOwner(async (ctx) => {
		await (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).removeThing!({ thing: stray }, ctx);
	});

	const first = await make(h.workspace, "First", "First goal");
	await h.held(first, goalIs("First goal"), context);
	assert.match(await section(), /First goal/);
	await assert.rejects(make(h.workspace, "Second", "Second goal"), /a project already/);
	// One can still be moved in: the first stays what its agents work with, and both stay there.
	const second = await make(PI_WORKSPACE, "Second", "Second goal");
	await asOwner(async (ctx) => {
		const from = (await ctx.get(Workspace, { workspace: PI_WORKSPACE })).info.value.workspace;
		await (await ctx.get(Workspace, { workspace: h.workspace })).moveThing!({ thing: second, from }, ctx);
	});
	await h.held(second, (held) => held.depth === 0 && goalIs("Second goal")(held), context);
	h.respond([
		script('return await tools.benv__projects__project__remember({ line: "Kept in the first" });'),
		fauxAssistantMessage([fauxText("Noted.")]),
	]);
	assert.equal((await h.ask("Remember it.", context)).status, "done");
	await h.held(first, ({ ref }) => /Kept/.test((ref as { memory?: { value: string } }).memory?.value ?? ""), context);
	let now = "";
	h.respond([
		({ messages }) => {
			now = JSON.stringify(messages);
			return fauxAssistantMessage([fauxText("Hello.")]);
		},
	]);
	await h.ask("Hi", context);
	assert.match(now, /First goal[\s\S]*New in the shared memory, notes by agents[\s\S]*Kept in the first/);
	assert.doesNotMatch(now, /Second goal/);
	assert.deepEqual(h.errors, []);
});
