// The liveness-ping helpers: the canned ping task instructs a trivial immediate heartbeat (no work), and the note
// explains the two-layer (synchronous woke / asynchronous heartbeat) semantics.

import assert from "node:assert/strict";
import { it } from "node:test";
import { buildPingNote, buildPingTask } from "../src/ping.ts";

it("buildPingTask instructs an immediate heartbeat and no work", () => {
	const task = buildPingTask();
	assert.match(task, /LIVENESS PING/);
	assert.match(task, /"result":"alive"/);
	assert.match(task, /callbackUrl/);
	assert.match(task, /No work is required/);
});

it("buildPingNote reflects whether the wake fired", () => {
	assert.match(buildPingNote(true), /heartbeat will arrive/);
	assert.match(buildPingNote(true), /timeout notice/);
	assert.match(buildPingNote(false), /did not fire/);
});
