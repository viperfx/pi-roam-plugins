// The watch of pull requests looks at every project of the Pi, however many there are.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, until, Workspace } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { type ProjectId, ProjectKind } from "../contract.ts";
import { pluginCopy } from "./plugin-copy.ts";

/** One more than a list's first page holds. */
const PROJECTS = 51;

it("follows the pull requests of projects beyond a list's first page", async (t) => {
	const bin = await mkdtemp(join(tmpdir(), "pi-projects-gh-"));
	const path = process.env.PATH;
	await writeFile(
		join(bin, "gh"),
		`#!/bin/sh\nif [ "$1" = api ]; then echo maya; exit; fi\necho '{"state":"OPEN","title":"Export comments","author":{"login":"maya"}}'\n`,
	);
	await chmod(join(bin, "gh"), 0o755);
	process.env.PATH = `${bin}${delimiter}${path}`;
	process.env.BENV_PROJECTS_WATCH_MS = "500";
	const copy = await pluginCopy();
	const server = await testServer({ plugins: [copy.dir] }, context);
	t.after(async () => {
		await server.close(context);
		await copy.remove();
		process.env.PATH = path;
		delete process.env.BENV_PROJECTS_WATCH_MS;
		await rm(bin, { recursive: true, force: true });
	});
	const url = "https://github.com/acme/films/pull/7";
	const principal = await owner(server, context);
	const made = await server.host.root(
		async (ctx) => {
			const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
			const all = [];
			for (let n = 0; n < PROJECTS; n++) {
				const input = { kind: SessionWorkspace.name, name: `Films ${n}`, input: {} } as never;
				const { workspace } = await pi.makeWorkspace!(input, ctx);
				const here = await ctx.get(Workspace, { workspace });
				const { thing } = await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx);
				all.push({ workspace, thing: thing as ProjectId });
			}
			return all;
		},
		context,
		{ principal },
	);
	await server.host.root(async (ctx) => {
		const projects = await Promise.all(made.map((params) => ctx.get(ProjectKind.contract, params)));
		for (const project of projects)
			await project.addPulls!({ conversation: "2" as ConversationKey, pulls: [url], opened: true }, ctx);
		for (const [n, project] of projects.entries())
			await until(project.pulls!, (pulls) => pulls[url]?.is.state === "open", within(`project ${n}`, ctx));
	}, context);
	assert.deepEqual(server.errors, []);
});
