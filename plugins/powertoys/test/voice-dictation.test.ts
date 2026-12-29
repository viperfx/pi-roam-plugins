import assert from "node:assert/strict";
import { it } from "node:test";
import { Dictation, type DictationState, NO_PROGRESS_MS } from "../voice/dictation.ts";
import type { RecognitionBackend, RecognitionRequest } from "../voice/recognition.ts";

function composer(finish?: () => void) {
	let draft: readonly string[] | undefined = ["draft"];
	const states: DictationState[] = [];
	const seen: RecognitionRequest[] = [];
	const inserts: string[] = [];
	const backend: RecognitionBackend = {
		start: (request) => {
			seen.push(request);
			return finish ? { finish } : undefined;
		},
	};
	const run = new Dictation({
		read: () => draft,
		show: (state) => states.push(state),
		watch: () => {},
		insert: (text) => {
			inserts.push(text);
			draft = [...(draft ?? []), text];
		},
	});
	return {
		run,
		states,
		inserts,
		edit: (next: readonly string[] | undefined) => {
			draft = next;
		},
		start: () => {
			assert.ok(draft);
			run.start(backend, "pt-PT", draft);
			const request = seen.at(-1);
			assert.ok(request);
			return request;
		},
	};
}

it("runs a server-shaped adapter with locale, progress, deduplication and reason-aware cleanup", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout"] });
	const { run, start, states, inserts } = composer();
	const { locale, report, signal } = start();
	assert.equal(locale, "pt-PT");
	report({ kind: "listening" });
	report({ kind: "processing" });
	report({ kind: "final", id: 1, text: " first " });
	report({ kind: "final", id: 1, text: "repeat" });
	context.mock.timers.tick(1);
	assert.deepEqual(inserts, ["first"]);
	assert.equal(run.active, true, "own insert advances the accepted draft reference");
	report({ kind: "final", id: 2, text: "second" });
	report({ kind: "ended" });
	report({ kind: "final", id: 3, text: "after end" });
	context.mock.timers.tick(1);
	assert.deepEqual(inserts, ["first", "second"]);
	assert.deepEqual(states, ["starting", "listening", "processing", "stopped"]);
	assert.equal(signal.reason, "ended");
});

it("revokes old runs before abort callbacks, with cancellation before deferred insert", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout"] });
	const a = composer();
	const first = a.start();
	first.signal.addEventListener("abort", () => first.report({ kind: "final", id: 7, text: "on abort" }));
	first.report({ kind: "final", id: 1, text: "pending" });
	a.run.cancel("user");
	assert.equal(first.signal.reason, "user");
	const second = a.start();
	first.report({ kind: "failure", problem: "permission" });
	first.report({ kind: "final", id: 2, text: "old" });
	second.report({ kind: "final", id: 1, text: "new" });
	context.mock.timers.tick(1);
	assert.deepEqual(a.inserts, ["new"]);
	const b = composer();
	const other = b.start();
	assert.equal(second.signal.reason, "superseded");
	second.report({ kind: "final", id: 2, text: "retired" });
	b.run.cancel("unmounted");
	assert.equal(other.signal.reason, "unmounted");
	context.mock.timers.tick(1);
	assert.deepEqual(a.inserts, ["new"]);
});

it("checks the exact value again before inserting and ignores failure or timeout after cancellation", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout"] });
	const a = composer();
	const first = a.start();
	first.report({ kind: "final", id: 1, text: "pending" });
	a.edit(["draft"]); // Same words, different native value identity.
	context.mock.timers.tick(1);
	assert.equal(first.signal.reason, "draft-changed");
	assert.deepEqual(a.inserts, []);
	const second = a.start();
	context.mock.timers.tick(NO_PROGRESS_MS);
	assert.equal(second.signal.reason, "timeout");
	assert.equal(a.states.at(-1), "timeout");
	const third = a.start();
	third.report({ kind: "final", id: 1, text: "pending" });
	third.report({ kind: "failure", problem: "permission" });
	context.mock.timers.tick(NO_PROGRESS_MS);
	assert.equal(third.signal.reason, "failure");
	assert.equal(a.states.at(-1), "permission");
	assert.deepEqual(a.inserts, []);
});

it("finishes capture once for a batch backend and guards pending processing against edits and cancellation", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout"] });
	let finishCount = 0;
	const a = composer(() => {
		finishCount++;
	});
	const first = a.start();
	first.report({ kind: "listening" });
	a.run.stop();
	assert.equal(finishCount, 1);
	assert.equal(a.states.at(-1), "finishing");
	assert.equal(first.signal.aborted, false);
	first.report({ kind: "listening" }); // A queued capture notification must not leave the finishing state.
	assert.equal(a.states.at(-1), "finishing");
	first.report({ kind: "final", id: 2, text: "batch result" });
	first.report({ kind: "ended" });
	context.mock.timers.tick(1);
	assert.deepEqual(a.inserts, ["batch result"]);
	assert.equal(first.signal.reason, "ended");

	const second = a.start();
	second.report({ kind: "processing" });
	a.run.stop();
	second.report({ kind: "final", id: 1, text: "old batch draft" });
	a.edit(["new draft"]);
	context.mock.timers.tick(1);
	assert.equal(second.signal.reason, "draft-changed");
	second.report({ kind: "final", id: 2, text: "late batch draft" });
	assert.deepEqual(a.inserts, ["batch result"]);

	const third = a.start();
	third.report({ kind: "listening" });
	a.run.stop();
	third.report({ kind: "final", id: 1, text: "queued while processing" });
	a.run.stop();
	assert.equal(finishCount, 3);
	assert.equal(third.signal.reason, "user");
	context.mock.timers.tick(1);
	assert.deepEqual(a.inserts, ["batch result"]);
});

it("aborts a pending start or a finish without progress, and does not restart", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout"] });
	let finishCount = 0;
	const a = composer(() => {
		finishCount++;
	});
	const pending = a.start();
	a.run.stop();
	assert.equal(pending.signal.reason, "user");
	assert.equal(finishCount, 0);

	const listening = a.start();
	listening.report({ kind: "listening" });
	context.mock.timers.tick(NO_PROGRESS_MS - 1);
	a.run.stop();
	assert.equal(finishCount, 1);
	assert.equal(a.states.at(-1), "finishing");
	context.mock.timers.tick(NO_PROGRESS_MS - 1);
	assert.equal(listening.signal.aborted, false, "finish gets a new bounded wait");
	context.mock.timers.tick(1);
	assert.equal(listening.signal.reason, "timeout");
	assert.equal(a.states.at(-1), "timeout");
	listening.report({ kind: "final", id: 1, text: "late after timeout" });
	listening.report({ kind: "ended" });
	context.mock.timers.tick(NO_PROGRESS_MS);
	assert.deepEqual(a.inserts, []);
	assert.equal(a.run.active, false);
});

it("reports a clean browser end at the deadline ahead of the deferred flush", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout"] });
	const a = composer();
	let run: RecognitionRequest | undefined;
	setTimeout(() => run?.report({ kind: "ended" }), NO_PROGRESS_MS);
	run = a.start();
	context.mock.timers.tick(NO_PROGRESS_MS + 1);
	assert.equal(run.signal.reason, "ended");
	assert.equal(a.states.at(-1), "silence");
	assert.deepEqual(a.inserts, []);
});
