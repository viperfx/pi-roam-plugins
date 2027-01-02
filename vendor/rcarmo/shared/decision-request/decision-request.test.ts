import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	checkValue,
	epochNow,
	type PersonId,
	type RequestId,
	type RequestOutcome,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { checkMatter, type Matter, Matter as MatterSchema, project } from "./matter.ts";
import { checkNativeInput, safeId } from "./protocol.ts";
import { attested, bindingFor, DecisionStore, type Intent } from "./store.server.ts";

const input = checkNativeInput({
	about: "Opening hours",
	questions: [
		{
			question: "Which day?",
			choices: ["Monday", "Tuesday", "Friday"],
			several: true,
			suggested: ["Monday", "Friday"],
		},
		{ question: "Which room?" },
	],
	correlation: "00000000-0000-4000-8000-000000000002",
});
const request = "00000000-0000-7000-8000-000000000001" as RequestId;
const expires = Date.now() + 60_000;
const origin = { session: "session" as SessionId, conversation: "2", toolCall: "call" };
const binding = bindingFor(request, input, origin, expires);
const ada = { person: "Ada" as PersonId, name: "Ada" };
const lee = { person: "Lee" as PersonId, name: "Lee" };
const yes = () => {};
const guard = { revision: 0, draftRevision: 0 };

it("validates bounded requests and projects only the open rows and displayed note", () => {
	const { correlation: _correlation, ...matter } = input;
	assert.throws(() => checkNativeInput({ ...matter, correlation: "00000000-0000-7000-8000-000000000002" }));
	assert.equal(checkValue(MatterSchema, matter), undefined);
	assert.equal(checkValue(MatterSchema, { ...matter, session: "different" }) !== undefined, true);
	for (const malformed of [
		[{ question: "Pick", choices: ["A", "B"] }],
		[{ question: "Pick", several: true, choices: ["A", "B"], suggested: ["a"] }],
		[{ question: "Pick", choices: ["A", "B"], suggested: ["A", "B"] }],
		[{ question: "Pick", choices: ["A", "B"], several: true, suggested: ["A", "A"] }],
		[{ question: "Pick", choices: ["A", "A"], suggested: [] }],
		[{ question: "Pick", choices: ["A", " "], suggested: [] }],
		[{ question: "  " }],
		[{ question: "Words", suggested: [] }],
		Array.from({ length: 7 }, () => ({ question: "Too many" })),
	])
		assert.throws(() => checkMatter({ ...matter, questions: malformed } as Matter));
	for (const bad of ["0", " 2", "02", "9007199254740992", "1e1", "30\n"]) assert.equal(safeId(bad), undefined);
	assert.equal(safeId("9007199254740991"), Number.MAX_SAFE_INTEGER);
	assert.throws(() => checkNativeInput({ ...input, origin }));
	const selected = project(
		matter,
		{
			each: { q1: { picks: ["Monday", "Friday"], words: "Known." }, q4: { picks: [], words: "invisible" } },
			all: "invisible note",
		},
		3,
		false,
	);
	assert.equal(selected.remaining, 2);
	assert.deepEqual(JSON.parse(selected.text), {
		about: "Opening hours",
		answers: [{ row: 1, question: "Which day?", selected: ["Monday", "Friday"], words: "Known." }],
		stillOpen: [{ row: 2, question: "Which room?" }],
	});
	assert.doesNotMatch(selected.text, /invisible/);
	assert.equal(project(matter, { each: {}, all: "For both" }, 3, true).remaining, 0);
	assert.throws(() => project(matter, { each: { q1: { picks: ["Friday"], words: "" } }, all: "Hidden" }, 2, true));
	assert.throws(() => project(matter, { each: { q1: { picks: ["Wrong case"], words: "" } } }, 3, true));
});

it("recovers a terminal commit after restart and erases drafts and the admitted outbox", async () => {
	const dir = await mkdtemp(join(tmpdir(), "decision-requests-store-"));
	let store = new DecisionStore(join(dir, "store.sqlite"));
	try {
		const bind = () => store.bind(binding, input);
		bind();
		assert.throws(() => store.bind({ ...binding, fingerprint: "different" }, input));
		assert.throws(() => store.bind({ ...binding, session: "elsewhere" as SessionId }, input));
		assert.throws(() => store.bind({ ...binding, request: "copy" as RequestId }, input));
		let checks = 0;
		assert.throws(
			() =>
				store.save(
					binding,
					input,
					ada.person,
					{ ...guard, full: true, draft: { each: {}, all: "not retained" } },
					() => {
						if (++checks === 2) throw new Error("revoked during commit");
					},
				),
			/revoked/,
		);
		assert.equal(store.snapshot(binding, input, ada.person, yes).draftRevision, 0);
		const record = store.save(
			binding,
			input,
			ada.person,
			{ ...guard, full: true, draft: { each: {}, all: "private" } },
			yes,
		);
		assert.equal(record.kind, "saved");
		assert.deepEqual(store.snapshot(binding, input, lee.person, yes).draft, { each: {}, all: "" });
		const final = store.prepare(
			binding,
			input,
			ada,
			{ kind: "send", full: true, reply: { each: {}, all: "Three guests" }, revision: 0, draftRevision: 1 },
			yes,
		);
		assert.equal(final.kind, "reserve");
		const intent = (final as { intent: Intent }).intent;
		assert.equal(store.next(bind()), undefined, "private intent is not a deliverable message");
		assert.equal(store.prepare(binding, input, lee, { kind: "skip", ...guard }, yes).kind, "conflict");
		store.close();
		store = new DecisionStore(join(dir, "store.sqlite"));
		const value = { receipt: intent.receipt };
		const outcome: RequestOutcome = {
			kind: "resolved",
			request,
			at: epochNow(),
			answers: [{ person: ada.person, answer: value }],
			result: value,
		};
		assert.equal(attested(request, intent, { ...outcome, answers: [{ person: lee.person, answer: value }] }), false);
		assert.equal(attested(request, intent, { ...outcome, result: { receipt: "old" } }), false);
		assert.equal(store.settle(request, outcome), true);
		assert.equal(store.settle(request, outcome), false);
		assert.throws(() => store.snapshot(binding, input, ada.person, yes));
		assert.equal(store.intent(request), undefined);
		const delivery = store.next(bind())!;
		assert.equal(delivery.sequence, 1);
		assert.equal(delivery.person, ada.person);
		assert.match(delivery.text, /Three guests/);
		assert.doesNotMatch(delivery.text, /private|not retained/);
		store.ack(delivery);
		assert.equal(store.next(bind()), undefined);
		store.remove(request);
		assert.equal(store.get(request), undefined);
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

it("does not release an uncommitted Skip; native decline and removal erase private records", () => {
	const store = new DecisionStore(":memory:");
	try {
		store.bind(binding, input);
		const save = store.save(
			binding,
			input,
			ada.person,
			{ ...guard, full: true, draft: { each: {}, all: "private" } },
			yes,
		);
		const reserved = store.prepare(binding, input, lee, { kind: "skip", ...guard }, yes);
		assert.equal(reserved.kind, "reserve");
		const receipt = store.intent(request)!.receipt;
		assert.equal(store.next(store.get(request)!), undefined);
		assert.equal(
			store.prepare(
				binding,
				input,
				ada,
				{ kind: "skip", revision: 0, draftRevision: save.snapshot.draftRevision },
				yes,
			).kind,
			"conflict",
		);
		store.unreserve(request, receipt);
		assert.equal(store.snapshot(binding, input, ada.person, yes).draft.all, "private");
		store.removePerson(ada.person);
		assert.equal(store.snapshot(binding, input, ada.person, yes).draft.all, "");
		assert.equal(
			store.settle(request, {
				request,
				kind: "declined",
				at: epochNow(),
				by: lee.person,
				why: "not a plugin receipt",
			}),
			false,
		);
		assert.equal(store.next(store.get(request)!), undefined);
	} finally {
		store.close();
	}
});
