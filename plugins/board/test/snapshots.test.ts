// The pure reactive-push plumbing for the live Board pane (PR4): snapshot diffing (`sameProjectTaskRow` /
// `sameProjectTasks`) and the subscribed-channel tracking + change-gated publish of `SnapshotHub`. No server, SQLite,
// live board, or Chord type is touched.

import assert from "node:assert/strict";
import { it } from "node:test";
import { SnapshotHub, sameProjectTaskRow, sameProjectTasks } from "../src/snapshots.ts";
import type { ProjectTaskRow, ProjectTasksResult } from "../src/view.ts";

/** A task row with sensible defaults; override per case. */
function row(over: Partial<ProjectTaskRow> = {}): ProjectTaskRow {
	return {
		id: "t1",
		channel: "work/demo",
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

/** A project-board snapshot with sensible defaults. */
function result(over: Partial<ProjectTasksResult> = {}): ProjectTasksResult {
	return { channel: "work/demo", project: "Demo", tasks: [row()], ...over };
}

it("sameProjectTaskRow is true for value-equal rows and false on any field change", () => {
	assert.equal(sameProjectTaskRow(row(), row()), true);
	for (const over of [
		{ id: "t2" },
		{ channel: "work/other" },
		{ text: "something else" },
		{ state: "claimed" },
		{ bot: "chief-of-staff" },
		{ claimUntil: "2026-01-01T01:00:00.000Z" },
		{ resultSnippet: "done" },
		{ createdAt: "2026-02-02T00:00:00.000Z" },
		{ isMine: true },
	] as Partial<ProjectTaskRow>[]) {
		assert.equal(sameProjectTaskRow(row(), row(over)), false, `expected change for ${JSON.stringify(over)}`);
	}
});

it("sameProjectTasks treats undefined, channel/project/length/row differences as not equal", () => {
	assert.equal(sameProjectTasks(undefined, undefined), true);
	assert.equal(sameProjectTasks(undefined, result()), false);
	assert.equal(sameProjectTasks(result(), undefined), false);
	assert.equal(sameProjectTasks(result(), result()), true);
	assert.equal(sameProjectTasks(result(), result({ channel: "work/x" })), false);
	assert.equal(sameProjectTasks(result(), result({ project: null })), false);
	assert.equal(sameProjectTasks(result(), result({ tasks: [] })), false);
	assert.equal(sameProjectTasks(result(), result({ tasks: [row({ state: "completed" })] })), false);
	// Same identity is trivially equal.
	const r = result();
	assert.equal(sameProjectTasks(r, r), true);
});

it("SnapshotHub tracks the viewed channels of its subscribers and clears them on unsubscribe", () => {
	const hub = new SnapshotHub();
	assert.deepEqual(hub.viewedChannels(), []);
	assert.equal(hub.size, 0);

	const stopA = hub.add({
		session: "s1",
		channel: "work/a",
		project: "A",
		profile: "pi/s1",
		notify: () => {},
		last: undefined,
	});
	const stopB = hub.add({
		session: "s2",
		channel: "work/b",
		project: "B",
		profile: "pi/s2",
		notify: () => {},
		last: undefined,
	});
	// Two sessions on the SAME channel collapse to one viewed channel.
	const stopB2 = hub.add({
		session: "s3",
		channel: "work/b",
		project: "B",
		profile: "pi/s3",
		notify: () => {},
		last: undefined,
	});

	assert.equal(hub.size, 3);
	assert.deepEqual(hub.viewedChannels().sort(), ["work/a", "work/b"]);
	assert.equal(hub.subscribersOf("work/b").length, 2);

	stopB();
	assert.deepEqual(hub.viewedChannels().sort(), ["work/a", "work/b"]); // s3 still watches work/b
	stopB2();
	assert.deepEqual(hub.viewedChannels(), ["work/a"]);
	stopA();
	assert.deepEqual(hub.viewedChannels(), []);
	// Unsubscribe is idempotent.
	stopA();
	assert.equal(hub.size, 0);
});

it("publish notifies a subscriber only when its snapshot changed, using its own profile", () => {
	const hub = new SnapshotHub();
	const seen: ProjectTasksResult[] = [];
	hub.add({
		session: "s1",
		channel: "work/a",
		project: "A",
		profile: "pi/s1",
		notify: (snap) => seen.push(snap),
		last: undefined,
	});

	const build = (): ProjectTasksResult => result({ channel: "work/a", project: "A" });

	// First publish pushes.
	assert.equal(hub.publish("work/a", build), 1);
	assert.equal(seen.length, 1);
	// Identical snapshot pushes nothing.
	assert.equal(hub.publish("work/a", build), 0);
	assert.equal(seen.length, 1);
	// A change pushes again.
	assert.equal(
		hub.publish("work/a", () =>
			result({ channel: "work/a", project: "A", tasks: [row({ state: "completed", resultSnippet: "ok" })] }),
		),
		1,
	);
	assert.equal(seen.length, 2);
	// A publish to a channel with no subscriber notifies nobody.
	assert.equal(hub.publish("work/none", build), 0);
});

it("publish builds a distinct snapshot per subscriber (per-session isMine)", () => {
	const hub = new SnapshotHub();
	const a: ProjectTasksResult[] = [];
	const b: ProjectTasksResult[] = [];
	hub.add({
		session: "s1",
		channel: "work/a",
		project: "A",
		profile: "pi/s1",
		notify: (s) => a.push(s),
		last: undefined,
	});
	hub.add({
		session: "s2",
		channel: "work/a",
		project: "A",
		profile: "pi/s2",
		notify: (s) => b.push(s),
		last: undefined,
	});

	// The build marks the row mine for s1 only.
	const notified = hub.publish("work/a", (sub) =>
		result({ channel: "work/a", project: "A", tasks: [row({ isMine: sub.profile === "pi/s1" })] }),
	);
	assert.equal(notified, 2);
	assert.equal(a[0].tasks[0].isMine, true);
	assert.equal(b[0].tasks[0].isMine, false);
});
