import assert from "node:assert/strict";
import { test } from "node:test";
import {
	answeredBy,
	checkDecision,
	checkReply,
	clampReply,
	declineText,
	formStatus,
	hasSuggestion,
	MAX,
	NOTHING,
	prepareSubmission,
	type Reply,
	replyText,
	saidAt,
	withSuggested,
} from "./decisions.ts";
import { BLOCKER, CHECKLIST } from "./fixtures.ts";

const ALL = ["first", "also", "name"];
const picks = (id: string, ...p: string[]): Reply => ({ each: { [id]: { picks: p, words: "" } }, all: "" });

test("a reply says each question with what was said, so it reads the same out of context, and names what is open", () => {
	const reply: Reply = { each: { first: { picks: ["Run the tests"], words: " but fast " } }, all: "" };
	assert.equal(
		replyText(CHECKLIST, reply, ["also", "name"]),
		"[Answer to what you asked: Order the release checklist]\n1. Which step goes first? Run the tests. “but fast”\nNot answered, and still open: 2. Which of these go in? 3. What is the release called?",
	);
	assert.equal(
		replyText(BLOCKER, { each: { blocker: { picks: [], words: "Neither" } }, all: "" }, []),
		"[Answer to what you asked: Goal blocked]\nThe budget is spent. What should happen? “Neither”",
	);
});

test("words to all of it alone answer all of it; otherwise only what was picked or written counts", () => {
	assert.deepEqual(answeredBy({ each: {}, all: "Do as you like" }, ALL), ALL);
	assert.deepEqual(answeredBy({ ...picks("first", "Run the tests"), all: "Thanks" }, ALL), ["first"]);
	assert.deepEqual(answeredBy({ each: { name: { picks: [], words: "  " } }, all: "" }, ALL), []);
});

test("suggestions only fill questions nothing was said to, and only the open ones", () => {
	const typed: Reply = { each: { first: { picks: ["Write the notes"], words: "" } }, all: "" };
	const filled = withSuggested(CHECKLIST, typed, ALL);
	assert.deepEqual(filled.each.first?.picks, ["Write the notes"], "an answer is never overwritten");
	assert.deepEqual(filled.each.also?.picks, ["Changelog", "Version bump"]);
	assert.equal(filled.each.name, undefined, "no suggestion, nothing filled");
	assert.equal(withSuggested(CHECKLIST, typed, ["first"]).each.also, undefined, "a closed question is left alone");
	assert.equal(hasSuggestion(CHECKLIST, filled, ALL), false);
	assert.equal(hasSuggestion(BLOCKER, { each: {}, all: "" }, ["blocker"]), false);
});

test("an answer is keyed by a stable id: reordering the questions doesn't misplace it", () => {
	const reordered = { ...CHECKLIST, questions: [...CHECKLIST.questions].reverse() };
	const reply = picks("first", "Run the tests");
	assert.deepEqual(
		answeredBy(
			reply,
			reordered.questions.map(({ id }) => id),
		),
		["first"],
	);
	assert.match(replyText(reordered, reply, []), /3\. Which step goes first\? Run the tests/);
});

test("a reply is checked for emptiness, length and choices that are not there, never for who may send it", () => {
	assert.deepEqual(checkReply(CHECKLIST, { each: {}, all: "" }), { ok: false, issue: "empty" });
	assert.deepEqual(checkReply(CHECKLIST, picks("first", "Nope")), { ok: false, issue: "unknown-choice" });
	assert.deepEqual(checkReply(CHECKLIST, { each: {}, all: "x".repeat(MAX.words + 1) }), {
		ok: false,
		issue: "too-long",
	});
	assert.deepEqual(checkReply(CHECKLIST, picks("first", "Run the tests")), { ok: true, answered: ["first"] });
	assert.deepEqual(checkReply(CHECKLIST, picks("first", "Run the tests", "Write the notes")), {
		ok: false,
		issue: "choice-count",
	});
	const clamped = clampReply(CHECKLIST, {
		each: { first: { picks: ["Nope", "Write the notes"], words: "y".repeat(MAX.words + 5) }, ghost: NOTHING },
		all: "",
	});
	assert.deepEqual(clamped.each.first?.picks, ["Write the notes"]);
	assert.equal(clamped.each.first?.words.length, MAX.words);
	assert.equal("ghost" in clamped.each, false);
});

test("only visible answers leave the private draft, even when IDs name Object properties", () => {
	const decision = {
		about: "Review",
		questions: [
			{ id: "__proto__", question: "First?", choices: ["Yes", "No"], suggested: ["Yes"] },
			{ id: "constructor", question: "Second?" },
			{ id: "closed", question: "Closed?" },
		],
	};
	const inherited = Object.create({ constructor: { picks: [], words: "Not mine" } });
	const prior = { picks: ["Invalid and hidden"], words: "Private" };
	const draft = { each: { ...inherited, closed: prior }, all: "General" };
	assert.deepEqual(answeredBy({ each: inherited, all: "" }, ["constructor", "__proto__"]), []);
	assert.deepEqual(checkReply(decision, { each: inherited, all: "" }), { ok: false, issue: "empty" });
	const filled = withSuggested(decision, draft, ["__proto__"]);
	const opened = prepareSubmission(decision, filled, ["__proto__"], false);
	assert.deepEqual(opened, {
		ok: true,
		answered: ["__proto__"],
		reply: { each: { ["__proto__"]: { picks: ["Yes"], words: "" } } },
	});
	const containsPrivateMetadata = { picks: ["Yes"], words: "OK", privateNote: "Do not send" };
	const review = prepareSubmission(
		decision,
		{ each: { ["__proto__"]: containsPrivateMetadata }, all: "" },
		["__proto__"],
		false,
	);
	assert.equal(review.ok, true);
	if (review.ok) {
		assert.deepEqual(saidAt(review.reply.each, "__proto__"), { picks: ["Yes"], words: "OK" });
		assert.notEqual(saidAt(review.reply.each, "__proto__")?.picks, containsPrivateMetadata.picks);
	}
	assert.equal(filled.each.closed, prior);
	assert.equal(filled.all, "General");
	assert.deepEqual(prepareSubmission(decision, draft, ["constructor"], false), { ok: false, issue: "empty" });
	assert.deepEqual(prepareSubmission(decision, draft, ["constructor", "__proto__"], true), {
		ok: true,
		answered: ["__proto__", "constructor"],
		reply: { each: {}, all: "General" },
	});
});

test("a decision that can't be answered as asked is refused with the reason", () => {
	assert.deepEqual(checkDecision(CHECKLIST), []);
	assert.deepEqual(checkDecision(BLOCKER), []);
	const bad = checkDecision({
		about: "x",
		questions: [
			{ id: "a", question: "Which?", choices: ["A", "A"] },
			{ id: "a", question: "Which?", choices: ["A", "B"], suggested: ["C"] },
		],
	});
	assert.equal(bad.length, 3);
	assert.match(bad.join("\n"), /same/);
	assert.match(bad.join("\n"), /repeated/);
	assert.match(bad.join("\n"), /"C" is suggested, but it is no choice/);
});

test("declining says that no answer comes, and is not a reply; deferring produces nothing at all", () => {
	assert.match(declineText(BLOCKER, ["blocker"]), /neither a yes nor a no/);
	assert.doesNotMatch(declineText(BLOCKER, ["blocker"]), /Answer to what you asked/);
});

test("who may answer and whether it is settled are separate facts: first-response, quorum, viewer, stale and refresh", () => {
	const base = { mayAnswer: true, iReplied: false, settled: false };
	assert.deepEqual(formStatus(base), { kind: "open" });
	assert.deepEqual(formStatus({ ...base, submitting: true }), { kind: "pending" });
	// A quorum request stays open after my reply.
	assert.deepEqual(formStatus({ ...base, iReplied: true }), { kind: "replied" });
	// A first-response request is settled by somebody else: the form is disabled and shows the permitted outcome only.
	assert.deepEqual(formStatus({ ...base, settled: true, outcome: "Settled by Bob" }), {
		kind: "settled",
		mine: false,
		outcome: "Settled by Bob",
	});
	assert.deepEqual(formStatus({ ...base, settled: true, iReplied: true }), {
		kind: "settled",
		mine: true,
		outcome: undefined,
	});
	// A viewer, or a person whose access was withdrawn after a refresh, has nothing to press.
	assert.deepEqual(formStatus({ ...base, mayAnswer: false }), { kind: "read-only" });
	assert.deepEqual(formStatus({ ...base, current: false }), { kind: "stale" });
});
