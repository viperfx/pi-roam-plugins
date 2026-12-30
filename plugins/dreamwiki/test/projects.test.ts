// Resolving a session to its active Roam project by walking a faked workspace tree. Pure: the live reads are injected,
// so these tests stand in a plain in-memory tree with no server, SQLite, or context.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	CODING_PROJECT_KIND,
	resolveSessionProjects,
	type WorkspaceFacts,
	type WorkspaceTree,
} from "../src/projects.ts";

const PI = "pi-root";

/** Builds a `WorkspaceTree` over a flat record of workspace facts (id -> facts). Unknown ids read as `null`. */
function treeOf(nodes: Record<string, WorkspaceFacts>, reads?: { count: number }): WorkspaceTree {
	return {
		piRoot: async () => PI,
		infoOf: async (id) => {
			if (reads) reads.count += 1;
			return nodes[id] ?? null;
		},
	};
}

const ws = (name: string, kind: string, parent: string | null): WorkspaceFacts => ({ name, kind, parent });

it("resolves a session to its nearest containing coding project", async () => {
	const tree = treeOf({
		"sess-1": ws("chat", "pi.sessions.session", "proj-1"),
		"proj-1": ws("Pi Roam Plugins", CODING_PROJECT_KIND, "area-1"),
		"area-1": ws("Work", "pi.things.workspace", PI),
	});
	const map = await resolveSessionProjects(["sess-1"], tree);
	assert.equal(map.get("sess-1"), "Pi Roam Plugins");
});

it("prefers a coding project even when a named workspace sits closer", async () => {
	// session -> named folder -> coding project -> root: the coding project wins despite being further up.
	const tree = treeOf({
		"sess-1": ws("chat", "pi.sessions.session", "folder-1"),
		"folder-1": ws("Scratch Folder", "pi.things.workspace", "proj-1"),
		"proj-1": ws("Adviice", CODING_PROJECT_KIND, PI),
	});
	const map = await resolveSessionProjects(["sess-1"], tree);
	assert.equal(map.get("sess-1"), "Adviice");
});

it("falls back to the nearest named ancestor workspace when there is no coding project", async () => {
	const tree = treeOf({
		"sess-1": ws("chat", "pi.sessions.session", "folder-1"),
		"folder-1": ws("Client Work", "pi.things.workspace", PI),
	});
	const map = await resolveSessionProjects(["sess-1"], tree);
	assert.equal(map.get("sess-1"), "Client Work");
});

it("resolves a scratch session living directly under Pi to null (Other)", async () => {
	const tree = treeOf({ "sess-1": ws("scratch", "pi.sessions.session", PI) });
	const map = await resolveSessionProjects(["sess-1"], tree);
	assert.equal(map.get("sess-1"), null);
});

it("resolves an unknown / missing session to null (Other)", async () => {
	const tree = treeOf({});
	const map = await resolveSessionProjects(["ghost"], tree);
	assert.equal(map.get("ghost"), null);
});

it("skips a blank-named ancestor and keeps walking for a named one", async () => {
	const tree = treeOf({
		"sess-1": ws("chat", "pi.sessions.session", "blank"),
		blank: ws("   ", "pi.things.workspace", "folder-1"),
		"folder-1": ws("Named Area", "pi.things.workspace", PI),
	});
	const map = await resolveSessionProjects(["sess-1"], tree);
	assert.equal(map.get("sess-1"), "Named Area");
});

it("memoizes shared ancestors so they are read once across sessions", async () => {
	const reads = { count: 0 };
	const tree = treeOf(
		{
			"sess-1": ws("a", "pi.sessions.session", "proj-1"),
			"sess-2": ws("b", "pi.sessions.session", "proj-1"),
			"proj-1": ws("Shared", CODING_PROJECT_KIND, PI),
		},
		reads,
	);
	const map = await resolveSessionProjects(["sess-1", "sess-2"], tree);
	assert.equal(map.get("sess-1"), "Shared");
	assert.equal(map.get("sess-2"), "Shared");
	// Two sessions + the one shared project = 3 distinct reads (proj-1 is not read twice).
	assert.equal(reads.count, 3);
});

it("resolves a session to null when its ancestry reads throw", async () => {
	const tree: WorkspaceTree = {
		piRoot: async () => PI,
		infoOf: async () => {
			throw new Error("boom");
		},
	};
	const map = await resolveSessionProjects(["sess-1"], tree);
	assert.equal(map.get("sess-1"), null);
});

it("returns an empty map for no sessions without touching the tree", async () => {
	let touched = false;
	const tree: WorkspaceTree = {
		piRoot: async () => {
			touched = true;
			return PI;
		},
		infoOf: async () => null,
	};
	const map = await resolveSessionProjects([], tree);
	assert.equal(map.size, 0);
	assert.equal(touched, false);
});
