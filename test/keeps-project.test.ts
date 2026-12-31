// A project's agents can't take it out of their session with Pi's own tools.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { openWorld, type World } from "./session-world.ts";

let w: World;
beforeEach(async () => {
	w = await openWorld();
});
afterEach(async () => {
	const errors = w?.errors ?? [];
	await w?.close();
	assert.deepEqual(errors, []);
});

it("keeps the project where it is, and lets agents tidy what else is there", async () => {
	const tidy =
		w.code(`const said = async (work) => { try { return JSON.stringify(await work()); } catch (error) { return String(error.message ?? error); } };
const { pi__things__workspace__things: things, pi__things__workspace__remove: remove, pi__things__workspace__move: move, pi__things__workspace__workspaces: places } = tools;
const [{ thing }] = [(await things({ kind: "benv__projects__project" }))].flatMap((all) => Array.isArray(all) ? all : all.things ?? all.rows);
const { document } = await tools.pi__markdown_documents__document__make({ name: "Draft", markdown: "x" });
const to = [(await places({}))].flatMap((all) => Array.isArray(all) ? all : all.workspaces ?? all.rows)[0].workspace;
return [await said(() => remove({ thing })), await said(() => move({ thing, to })), await said(() => remove({ thing: document }))].join("\\n");`);
	await w.start({
		main: [w.code('await spawn("Clips", "aa: go");'), "Started.", tidy, ...Array.from({ length: 9 }, () => "Heard.")],
		aa: [tidy, "TIDIED."],
	});
	await w.write("Make a film");
	await w.reports(1);
	await w.upTo(2);
	const answers = async (thread?: string) => {
		const conversation = thread === undefined ? undefined : await w.thread(thread);
		const { entries } = await w.view(conversation, () => true, "the conversation");
		return entries
			.filter((entry) => entry.model?.[0]?.role === "toolResult")
			.map((entry) => JSON.stringify((entry.model![0] as { content: unknown }).content));
	};
	for (const [last] of [(await answers("Clips")).slice(-1), (await answers()).slice(-1)]) {
		assert.equal(last!.split("agents can't delete or move the project they work in").length - 1, 2, last);
		assert.match(last!, /removed\\*":true/);
	}
});
