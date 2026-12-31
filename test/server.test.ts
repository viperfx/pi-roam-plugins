// The project kind on the server: a person sets the goal; one thread's note leaves the others as they are.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type ThingId, until } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ids, type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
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
			([one]) => one?.name === "Weekly" && one.artifact?.thing === project,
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

it("names an artifact by its own name, and only to those who may see it", async () => {
	const ann = await k.person("Ann");
	const vic = await k.person("Vic");
	const project = await k.thingIn(k.pi);
	await k.role(k.pi, project, { kind: "person", person: ann.person }, "editor");
	await k.role(k.pi, project, { kind: "person", person: vic.person }, "viewer");
	// Any thing will do for an artifact: the project itself is seen by both, the other by nobody.
	const artifacts = [
		{ thing: project as ThingId, name: "As it was called" },
		{ thing: "01a2cc98-0000-7000-8000-000000000000" as ThingId, name: "Not theirs" },
	];
	await k.holding(ann, k.pi, project, async (ref, ctx) => {
		for (const artifact of artifacts) {
			const { view } = await ref.addView!({}, ctx);
			await ref.setView!({ view, artifact }, ctx);
			await ref.setPin!({ pin: { kind: "thing", ...artifact }, pinned: true }, ctx);
		}
	});
	await k.holding(vic, k.pi, project, async (ref, ctx) => {
		const views = await until(ref.views!, (all) => all.length === 2, within("the views", ctx));
		const pins = await until(ref.pins!, (all) => all.length === 2, within("the pins", ctx));
		const names = [...views.map(({ artifact }) => artifact?.name), ...pins.map((pin) => "name" in pin && pin.name)];
		assert.notEqual(names[0], "As it was called");
		assert.ok(names[0], "its own name now");
		assert.deepEqual(names, [names[0], "", names[0], ""]);
	});
});

it("makes one project where one is made", async () => {
	await k.thingIn(k.pi);
	await assert.rejects(k.thingIn(k.pi), /a project already/);
});

it("keeps what an agent writes on one line each: its note, its steps, a line of memory", async () => {
	const session = ids.session("s1");
	const where = await k.workspace(session);
	const project = await k.thingIn(where);
	await k.holding({ kind: "worker", session }, where, project, async (ref, ctx) => {
		const conversation = "2" as ConversationKey;
		await ref.setNote!({ conversation, line: "Cut\nand\u2028ready" }, ctx);
		await ref.setPlan!({ conversation, steps: ["Cut\r\nit", "Share it"] }, ctx);
		await ref.remember!({ line: "Films are\n\n1080p" }, ctx);
		await until(ref.memory!, (memory) => memory === "- Films are 1080p", within("the memory", ctx));
		await until(ref.notes!, (notes) => notes[conversation]?.line === "Cut and ready", within("the note", ctx));
		await until(ref.plans!, (plans) => plans[conversation]?.steps[0] === "Cut it", within("the steps", ctx));
	});
});

it("keeps what it knows of a pull request while GitHub can't be read", async (t) => {
	const bin = await mkdtemp(join(tmpdir(), "pi-projects-gh-"));
	const path = process.env.PATH;
	t.after(async () => {
		process.env.PATH = path;
		await rm(bin, { recursive: true, force: true });
	});
	const answers = (script: string) =>
		writeFile(join(bin, "gh"), `#!/bin/sh\nif [ "$1" = api ]; then echo maya; exit; fi\n${script}\n`);
	await answers(
		`echo '{"state":"OPEN","title":"Export comments","author":{"login":"maya"},"statusCheckRollup":[{"conclusion":"SUCCESS"}]}'`,
	);
	await chmod(join(bin, "gh"), 0o755);
	process.env.PATH = `${bin}${delimiter}${path}`;

	const url = "https://github.com/acme/films/pull/7";
	const other = "https://github.com/acme/films/pull/8";
	const thing = await k.thingIn(k.pi);
	const conversation = "2" as ConversationKey;
	await k.host.root(async (ctx) => {
		const project = await ctx.get(ProjectKind.contract, { workspace: k.pi, thing });
		const open = { state: "open", checks: "passed", title: "Export comments" };
		await project.addPulls!({ conversation, pulls: [url], opened: true }, ctx);
		await project.pullNews!({}, ctx);
		const before = await until(project.pulls!, (all) => all[url] !== undefined, within("its state", ctx));
		assert.deepEqual(before[url]!.is, open);

		// The watch's read fails, then the page's, a minute later; one never read says so.
		await answers("exit 1");
		await project.addPulls!({ conversation, pulls: [other], opened: true }, ctx);
		await project.pullNews!({}, ctx);
		const watched = await until(project.pulls!, (all) => all[other] !== undefined, within("the watch", ctx));
		assert.deepEqual(watched[url]!.is, open);
		assert.equal(watched[other]!.is.state, "unknown");
		const now = Date.now();
		t.mock.method(Date, "now", () => now + 120_000);
		await project.refreshPulls!({}, ctx);
		const shown = await until(project.pulls!, (all) => all[url]!.at >= now + 120_000, within("the page", ctx));
		assert.deepEqual(shown[url]!.is, open);

		await answers(`echo '{"state":"MERGED","title":"Export comments","author":{"login":"maya"}}'`);
		await project.pullNews!({}, ctx);
		await until(project.pulls!, (all) => all[url]!.is.state === "merged", within("the next good read", ctx));
	}, context);
});
