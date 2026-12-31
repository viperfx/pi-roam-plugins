// The pure channel-routing helpers: `slugify` (project name -> one channel segment) and `resolveChannel` (project vs
// flat vs fallback). Plus an end-to-end check with a mock board client that a delegated task POSTs to the resolved
// per-project channel (the composition `resolveSessionProject` -> `slugify` -> `resolveChannel` -> `createTask`).

import assert from "node:assert/strict";
import { it } from "node:test";
import { resolveChannel, slugify } from "../src/channel.ts";
import { BoardClient } from "../src/client.ts";
import { resolveSessionProject, type WorkspaceFacts } from "../src/projects.ts";

it("slugify lowercases, collapses non-alnum to a single hyphen, and trims", () => {
	assert.equal(slugify("pi-roam-plugins"), "pi-roam-plugins");
	assert.equal(slugify("Pi Roam Plugins"), "pi-roam-plugins");
	assert.equal(slugify("  My Project!! (v2) "), "my-project-v2");
	assert.equal(slugify("foo___bar//baz"), "foo-bar-baz");
	assert.equal(slugify("---edge---"), "edge");
	assert.equal(slugify("ünïcodé name"), "n-cod-name");
});

it("slugify caps length and trims a trailing hyphen left by the cap, returning '' when nothing usable remains", () => {
	const long = "a".repeat(80);
	assert.equal(slugify(long).length, 60);
	// A 61st char that is a separator must not leave a trailing hyphen after the 60-char cap.
	assert.equal(slugify(`${"a".repeat(60)}-tail`), "a".repeat(60));
	assert.equal(slugify("!!!"), "");
	assert.equal(slugify(""), "");
});

it("resolveChannel: project mode with a resolvable project -> <base>/<slug>", () => {
	assert.equal(
		resolveChannel({ mode: "project", channel: "work", fallbackChannel: "work", project: "Pi Roam Plugins" }),
		"work/pi-roam-plugins",
	);
	// The base's trailing slashes are stripped before the slug is appended.
	assert.equal(
		resolveChannel({ mode: "project", channel: "work/", fallbackChannel: "work", project: "Adviice" }),
		"work/adviice",
	);
});

it("resolveChannel: flat mode always uses the fallback, ignoring any project", () => {
	assert.equal(
		resolveChannel({ mode: "flat", channel: "work", fallbackChannel: "work/other", project: "Pi Roam Plugins" }),
		"work/other",
	);
});

it("resolveChannel: an unresolved or unsluggable project in project mode uses the fallback", () => {
	assert.equal(resolveChannel({ mode: "project", channel: "work", fallbackChannel: "work", project: null }), "work");
	assert.equal(resolveChannel({ mode: "project", channel: "work", fallbackChannel: "work", project: "" }), "work");
	assert.equal(
		resolveChannel({ mode: "project", channel: "work", fallbackChannel: "work/scratch", project: "!!!" }),
		"work/scratch",
	);
});

/** A mock fetch recording each call, returning a created-task view so createTask resolves. */
function mockCreateFetch() {
	const calls: { url: string; body: unknown }[] = [];
	const impl = (async (url: string, init: RequestInit) => {
		const body = init.body ? JSON.parse(init.body as string) : undefined;
		calls.push({ url, body });
		return {
			ok: true,
			status: 200,
			json: async () => ({ task: { id: "1", channel: body.channel, text: "t", thread: "th", createdAt: "x" } }),
			text: async () => "",
		} as Response;
	}) as unknown as typeof fetch;
	return { impl, calls };
}

it("delegate composition: a session in a coding project POSTs the task to work/<project-slug>", async () => {
	// A small two-level tree: session 'S' under coding project 'P' (named 'Pi Roam Plugins') under the Pi root.
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "", kind: "pi.session", parent: "P" },
		P: { name: "Pi Roam Plugins", kind: "pi.coding.project", parent: "ROOT" },
	};
	const project = await resolveSessionProject("S", {
		piRoot: async () => "ROOT",
		infoOf: async (id) => facts[id] ?? null,
	});
	assert.equal(project, "Pi Roam Plugins");

	const channel = resolveChannel({ mode: "project", channel: "work", fallbackChannel: "work", project });
	const { impl, calls } = mockCreateFetch();
	const client = new BoardClient({ base: "http://127.0.0.1:4100/api/board", token: () => "tok", fetchImpl: impl });
	await client.createTask({ channel, text: "do it", labels: { bot: "last30days" }, profile: "pi/S" });

	assert.equal(calls.length, 1);
	assert.equal((calls[0].body as { channel: string }).channel, "work/pi-roam-plugins");
});

it("delegate composition: a scratch session (no project) POSTs to the fallback channel", async () => {
	// A session directly under the Pi root resolves to no project.
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "", kind: "pi.session", parent: "ROOT" },
	};
	const project = await resolveSessionProject("S", {
		piRoot: async () => "ROOT",
		infoOf: async (id) => facts[id] ?? null,
	});
	assert.equal(project, null);

	const channel = resolveChannel({ mode: "project", channel: "work", fallbackChannel: "work", project });
	const { impl, calls } = mockCreateFetch();
	const client = new BoardClient({ base: "http://127.0.0.1:4100/api/board", token: () => "tok", fetchImpl: impl });
	await client.createTask({ channel, text: "do it", profile: "pi/S" });

	assert.equal((calls[0].body as { channel: string }).channel, "work");
});
