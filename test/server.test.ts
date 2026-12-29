// The project kind on the server: a person sets the goal; one thread's note leaves the others as they are.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type ThingId, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { ProjectKind, VIEWS_KEPT } from "../contract.ts";
import { projectsPlugin } from "../plugin.ts";
import server from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let k: KindServer<typeof ProjectKind>;
beforeEach(async () => {
	k = await kindServer({ name: projectsPlugin.name, root: ROOT, server }, ProjectKind, context);
});
afterEach(() => k.close());

it("lets an Editor set the goal, and a Viewer only read it", async () => {
	const ann = await k.person("Ann");
	const vic = await k.person("Vic");
	const project = await k.thingIn(k.pi);
	await k.role(k.pi, project, { kind: "person", person: ann.person }, "editor");
	await k.role(k.pi, project, { kind: "person", person: vic.person }, "viewer");
	await k.holding(ann, k.pi, project, async (ref, ctx) => {
		await ref.setGoal!({ goal: "Ship inline comments" }, ctx);
		assert.equal(ref.setNote, undefined, "notes are the agents'");
	});
	await k.holding(vic, k.pi, project, async (ref, ctx) => {
		await until(ref.goal!, (goal) => goal === "Ship inline comments", within("the goal", ctx));
		assert.equal(ref.setGoal, undefined);
	});
});

it("keeps lines added while a person edits the memory, and refuses to overwrite any other change", async () => {
	const ann = await k.person("Ann");
	const project = await k.thingIn(k.pi);
	await k.role(k.pi, project, { kind: "person", person: ann.person }, "editor");
	await k.holding(ann, k.pi, project, async (ref, ctx) => {
		await ref.setMemory!({ memory: "- Use bun", was: "" }, ctx);
		// Edited from the empty memory while the line above came in.
		await ref.setMemory!({ memory: "Films. ", was: "" }, ctx);
		await until(ref.memory!, (memory) => memory === "Films. - Use bun", within("both", ctx));
		await assert.rejects(ref.setMemory!({ memory: "- Use npm", was: "- Use node" }, ctx));
	});
});

it("keeps a view's name and artifact apart", async () => {
	const ann = await k.person("Ann");
	const project = await k.thingIn(k.pi);
	await k.role(k.pi, project, { kind: "person", person: ann.person }, "editor");
	await k.holding(ann, k.pi, project, async (ref, ctx) => {
		assert.equal(ref.showArtifact, undefined, "the agents' way");
		const { view } = await ref.addView!({}, ctx);
		const artifact = { thing: project as ThingId, name: "Digest" };
		await ref.setView!({ view, artifact }, ctx);
		await ref.setView!({ view, name: "Weekly" }, ctx);
		await until(
			ref.views!,
			([one]) => one?.name === "Weekly" && one.artifact?.name === "Digest",
			within("both", ctx),
		);
		await ref.setView!({ view, name: "" }, ctx);
		await until(ref.views!, ([one]) => one !== undefined && one.name === undefined, within("its own name", ctx));
		await ref.removeView!({ view }, ctx);
		await until(ref.views!, (views) => views.length === 0, within("none", ctx));
		await assert.rejects(ref.setView!({ view, name: "Late" }, ctx));
		for (let n = 0; n < VIEWS_KEPT; n++) await ref.addView!({}, ctx);
		await assert.rejects(ref.addView!({}, ctx));
	});
});

it("makes one project where one is made", async () => {
	await k.thingIn(k.pi);
	await assert.rejects(k.thingIn(k.pi), /a project already/);
});
