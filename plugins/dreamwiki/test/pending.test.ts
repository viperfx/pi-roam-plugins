// The pending-note lifecycle in the store: consolidate enqueues a wiki write, the confirm loop marks it written, the
// retry cap bounds re-delivery, and the delivery decision (dry_run / no_target / delivered) is correct.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { SynthConfig } from "../contract.ts";
import { MAX_DELIVERY_ATTEMPTS, SignalStore } from "../store.ts";

const DAY = "2025-01-05";
const AT = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00Z`);
const NOW = Date.parse("2025-01-06T03:00:00Z");
const deterministic: SynthConfig = { enabled: false, model: null, prompt: "p" };

function withSignal(): SignalStore {
	const store = new SignalStore(":memory:");
	store.recordSignal("session-A", "built the thing", AT("09:00"));
	return store;
}

const base = (over: Record<string, unknown>) => ({
	dayIso: DAY,
	nowMs: NOW,
	trigger: "scheduled" as const,
	force: false,
	config: deterministic,
	...over,
});

it("dry run (no deliver) enqueues nothing", async () => {
	const store = withSignal();
	const r = await store.consolidate(base({ deliver: false, targetSession: "sess-X" }));
	assert.equal(r.delivery, "dry_run");
	assert.equal(r.pendingId, null);
	assert.equal(store.pendingWritesCount(), 0);
	store.close();
});

it("deliver with no target session reports no_target and enqueues nothing", async () => {
	const store = withSignal();
	const r = await store.consolidate(base({ deliver: true, targetSession: null }));
	assert.equal(r.delivery, "no_target");
	assert.match(r.reason ?? "", /target session/i);
	assert.equal(store.pendingWritesCount(), 0);
	store.close();
});

it("deliver with a target session enqueues a pending write with create + append artefacts", async () => {
	const store = withSignal();
	const r = await store.consolidate(base({ deliver: true, targetSession: "sess-X", newPendingId: () => "pid-1" }));
	assert.equal(r.delivery, "delivered");
	assert.equal(r.pendingId, "pid-1");
	const pending = store.pendingUnwritten();
	assert.equal(pending.length, 1);
	assert.equal(pending[0]?.pendingId, "pid-1");
	assert.equal(pending[0]?.noteName, "journal-2025-01-05");
	assert.match(pending[0]?.fullNote ?? "", /^---\ntype: Journal\ndate: 2025-01-05T00:00:00\.000Z\n---/);
	assert.match(pending[0]?.fullNote ?? "", /# Journal 2025-01-05/); // plain-space title
	assert.match(pending[0]?.section ?? "", /## Dream Wiki \(Roam\)/);
	assert.doesNotMatch(pending[0]?.section ?? "", /# Journal/); // the section has no H1
	assert.doesNotMatch(pending[0]?.section ?? "", /type: Journal/); // the section has no frontmatter
	assert.equal(store.pendingWritesCount(), 1);
	store.close();
});

it("confirming a write marks it written and clears it from the pending/unwritten lists", async () => {
	const store = withSignal();
	await store.consolidate(base({ deliver: true, targetSession: "sess-X", newPendingId: () => "pid-1" }));
	assert.equal(store.resolvePending("pid-1", true, NOW), true);
	assert.equal(store.pendingWritesCount(), 0);
	assert.equal(store.pendingUnwritten().length, 0);
	// A second confirm of the same id changes nothing (already written).
	assert.equal(store.resolvePending("pid-1", true, NOW), false);
	// An unknown id resolves nothing.
	assert.equal(store.resolvePending("nope", true, NOW), false);
	store.close();
});

it("stops retrying a pending write once it hits the attempt cap", async () => {
	const store = withSignal();
	await store.consolidate(base({ deliver: true, targetSession: "sess-X", newPendingId: () => "pid-1" }));
	for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i++) store.noteAttempt("pid-1", NOW);
	assert.equal(store.pendingUnwritten().length, 0); // over the cap: no longer retried
	assert.equal(store.pendingWritesCount(), 1); // still counted as pending (abandoned, flagged for the owner)
	store.close();
});

it("records a failure detail without marking the note written", async () => {
	const store = withSignal();
	await store.consolidate(base({ deliver: true, targetSession: "sess-X", newPendingId: () => "pid-1" }));
	assert.equal(store.resolvePending("pid-1", false, NOW, "wiki offline"), true);
	assert.equal(store.pendingUnwritten().length, 1); // still pending after a failure
	store.close();
});
