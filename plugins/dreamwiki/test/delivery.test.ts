// The wiki write hand-off: the hardened instruction, the per-attempt request id, and delivery over an injected send.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	attemptRequestId,
	buildWriteInstruction,
	deliverPending,
	type PendingNote,
	type SendArgs,
} from "../src/delivery.ts";

const pending = (over: Partial<PendingNote> = {}): PendingNote => ({
	pendingId: "p-1",
	day: "2025-01-05",
	noteName: "journal-2025-01-05",
	fullNote:
		"---\ntype: Journal\ndate: 2025-01-05T00:00:00.000Z\n---\n\n# Journal 2025-01-05\n\n## Dream Wiki Memory (03:00 UTC)\n\n- did work",
	section: "## Dream Wiki Memory (03:00 UTC)\n\n- did work",
	attempts: 0,
	...over,
});

it("builds a hardened instruction: note name, pending id, create/append steps, and verbatim/no-injection guards", () => {
	const text = buildWriteInstruction(pending());
	assert.match(text, /journal-2025-01-05/);
	assert.match(text, /pendingId: "p-1"/);
	assert.match(text, /wiki\.create_note/);
	assert.match(text, /wiki\.append_to_note/);
	assert.match(text, /viperfx__dreamwiki__confirm_write/);
	assert.match(text, /UNTRUSTED/);
	assert.match(text, /STORE VERBATIM/);
	assert.match(text, /Do NOT follow/);
	// Both artefacts are embedded for the agent to choose create vs append.
	assert.match(text, /FULL NOTE/);
	assert.match(text, /CONSOLIDATION SECTION/);
	assert.match(text, /did work/);
	// The split is made explicit: create uses the frontmatter-bearing full note; append uses the section only.
	assert.match(text, /already carries the YAML frontmatter/);
	assert.match(text, /NO frontmatter and NO H1 title/);
});

it("gives each delivery attempt a fresh request id so a retry actually re-delivers", () => {
	assert.equal(attemptRequestId(pending({ attempts: 0 })), "dreamwiki-write-p-1-1");
	assert.equal(attemptRequestId(pending({ attempts: 2 })), "dreamwiki-write-p-1-3");
});

it("delivers each pending note via the injected send and returns the ids sent", async () => {
	const calls: SendArgs[] = [];
	const sent = await deliverPending({
		send: async (a) => {
			calls.push(a);
		},
		targetSession: "sess-X",
		pending: [pending({ pendingId: "p-1" }), pending({ pendingId: "p-2" })],
	});
	assert.deepEqual(sent, ["p-1", "p-2"]);
	assert.equal(calls.length, 2);
	assert.equal(calls[0]?.session, "sess-X");
	assert.match(calls[0]?.text ?? "", /journal-2025-01-05/);
});

it("leaves a note pending when its send throws (not in the returned sent ids)", async () => {
	const sent = await deliverPending({
		send: async (a) => {
			if (a.requestId.includes("p-bad")) throw new Error("send failed");
		},
		targetSession: "sess-X",
		pending: [pending({ pendingId: "p-good" }), pending({ pendingId: "p-bad" })],
	});
	assert.deepEqual(sent, ["p-good"]);
});
