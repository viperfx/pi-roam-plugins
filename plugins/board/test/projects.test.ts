// The session -> project resolver (copied from viperfx.dreamwiki): nearest `pi.coding.project` ancestor wins, else the
// nearest named ancestor below Pi, else `null`. The session's own workspace is never its project. Fail-open on throws.

import assert from "node:assert/strict";
import { it } from "node:test";
import { resolveProjectWorkspace, resolveSessionProject, type WorkspaceFacts } from "../src/projects.ts";

const tree = (facts: Record<string, WorkspaceFacts>, piRoot = "ROOT") => ({
	piRoot: async () => piRoot,
	infoOf: async (id: string) => facts[id] ?? null,
});

it("resolves to the nearest containing coding project, not the session's own workspace", async () => {
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "Session name", kind: "pi.session", parent: "P" },
		P: { name: "My Project", kind: "pi.coding.project", parent: "ROOT" },
	};
	assert.equal(await resolveSessionProject("S", tree(facts)), "My Project");
});

it("prefers a deeper coding project over a shallower named folder", async () => {
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "", kind: "pi.session", parent: "P" },
		P: { name: "Inner", kind: "pi.coding.project", parent: "F" },
		F: { name: "Folder", kind: "pi.folder", parent: "ROOT" },
	};
	assert.equal(await resolveSessionProject("S", tree(facts)), "Inner");
});

it("falls back to the nearest named ancestor workspace when there is no coding project", async () => {
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "", kind: "pi.session", parent: "F" },
		F: { name: "Workspace folder", kind: "pi.folder", parent: "ROOT" },
	};
	assert.equal(await resolveSessionProject("S", tree(facts)), "Workspace folder");
});

it("resolves a session directly under the Pi root to null", async () => {
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "", kind: "pi.session", parent: "ROOT" },
	};
	assert.equal(await resolveSessionProject("S", tree(facts)), null);
});

it("fails open to null when a workspace read throws", async () => {
	assert.equal(
		await resolveSessionProject("S", {
			piRoot: async () => "ROOT",
			infoOf: async () => {
				throw new Error("boom");
			},
		}),
		null,
	);
});

it("resolveProjectWorkspace returns the id of the nearest coding project, not its name", async () => {
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "Session", kind: "pi.session", parent: "P" },
		P: { name: "My Project", kind: "pi.coding.project", parent: "ROOT" },
	};
	assert.equal(await resolveProjectWorkspace("S", tree(facts)), "P");
});

it("resolveProjectWorkspace returns null when there is no coding project (even with a named folder)", async () => {
	const facts: Record<string, WorkspaceFacts> = {
		S: { name: "", kind: "pi.session", parent: "F" },
		F: { name: "Folder", kind: "pi.folder", parent: "ROOT" },
	};
	assert.equal(await resolveProjectWorkspace("S", tree(facts)), null);
});

it("resolveProjectWorkspace fails open to null when a read throws", async () => {
	assert.equal(
		await resolveProjectWorkspace("S", {
			piRoot: async () => "ROOT",
			infoOf: async () => {
				throw new Error("boom");
			},
		}),
		null,
	);
});
