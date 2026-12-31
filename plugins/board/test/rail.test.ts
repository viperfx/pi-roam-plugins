// The pure parts of the coding-rail Board fold (PR5): picking the session the fold subscribes with, and reducing a
// project's tasks to the open (ready + claimed) ones it counts and lists. No rail model, server, or live board.

import assert from "node:assert/strict";
import { it } from "node:test";
import { openTaskCount, openTaskRows, pickSession } from "../src/rail.ts";
import type { ProjectTaskRow } from "../src/view.ts";

/** A slim project row with sensible defaults; override per case. */
function row(over: Partial<ProjectTaskRow> = {}): ProjectTaskRow {
	return {
		id: "t1",
		channel: "work/pi-roam-plugins",
		text: "do the thing",
		state: "open",
		bot: null,
		claimUntil: null,
		resultSnippet: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		isMine: false,
		...over,
	};
}

it("pickSession takes the newest session (the rail lists sessions newest-first)", () => {
	assert.equal(pickSession([{ workspace: "sess-new" }, { workspace: "sess-old" }]), "sess-new");
});

it("pickSession returns null when the project has no sessions", () => {
	assert.equal(pickSession([]), null);
});

it("openTaskRows keeps only ready + claimed tasks, dropping terminal ones", () => {
	const rows = openTaskRows([
		row({ id: "a", state: "open" }),
		row({ id: "b", state: "claimed" }),
		row({ id: "c", state: "completed" }),
		row({ id: "d", state: "failed" }),
		row({ id: "e", state: "cancelled" }),
	]);
	assert.deepEqual(
		rows.map((r) => r.id),
		["a", "b"],
	);
});

it("openTaskRows orders ready oldest-first then claimed newest-first (matching the pane)", () => {
	const rows = openTaskRows([
		row({ id: "r-new", state: "open", createdAt: "2026-01-02T00:00:00.000Z" }),
		row({ id: "r-old", state: "open", createdAt: "2026-01-01T00:00:00.000Z" }),
		row({ id: "c-old", state: "claimed", createdAt: "2026-01-01T00:00:00.000Z" }),
		row({ id: "c-new", state: "claimed", createdAt: "2026-01-02T00:00:00.000Z" }),
	]);
	assert.deepEqual(
		rows.map((r) => r.id),
		["r-old", "r-new", "c-new", "c-old"],
	);
});

it("openTaskCount counts the open (ready + claimed) tasks only", () => {
	assert.equal(
		openTaskCount([
			row({ state: "open" }),
			row({ state: "claimed" }),
			row({ state: "completed" }),
			row({ state: "done" }),
		]),
		2,
	);
	assert.equal(openTaskCount([]), 0);
});
