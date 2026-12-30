// The request-local injection state machine: cadence gating, fail-open, request-local attach/prune, and that a
// synthetic/unmatched request message yields no query text. Pure functions, tested directly.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { Message, UserMessage } from "@earendil-works/pi-roam/v1/worker";
import type { RecallResult } from "../src/recall-client.ts";
import {
	attachInjections,
	type InjectionState,
	messagePromptKey,
	pruneInjectionBlocks,
	resetOnCompaction,
	safeRecallBlock,
	shouldRequery,
	stateFor,
	stripRecallWrapper,
	userMessageText,
} from "../src/recall-inject.ts";

const user = (text: string, timestamp = 1): UserMessage => ({ role: "user", content: text, timestamp });

const hit = (over: Partial<RecallResult> = {}): RecallResult => ({
	text: "A passage.",
	documentId: "journal-2026-12-30.md",
	filename: "journal-2026-12-30.md",
	tags: ["type:Journal"],
	...over,
});

it("cadence: first turn always queries; everyTurns=0 never re-queries", () => {
	const state: InjectionState = { turns: 0, blocks: new Map() };
	assert.equal(shouldRequery(state, 1, 0), true); // first query of the conversation
	state.injectedAtTurn = 1;
	assert.equal(shouldRequery(state, 2, 0), false);
	assert.equal(shouldRequery(state, 9, 0), false);
});

it("cadence: everyTurns=N re-queries every N turns after the first", () => {
	const state: InjectionState = { turns: 0, injectedAtTurn: 1, blocks: new Map() };
	assert.equal(shouldRequery(state, 2, 3), false);
	assert.equal(shouldRequery(state, 3, 3), false);
	assert.equal(shouldRequery(state, 4, 3), true); // 4 - 1 >= 3
});

it("fail-open: a successful search yields a block, an empty one or a throw yields undefined", async () => {
	const ok = await safeRecallBlock("q", async () => [hit()], { maxResults: 4, maxTokens: 1500 });
	assert.ok(ok?.startsWith("<dreamwiki_recall>"));

	const empty = await safeRecallBlock("q", async () => [], { maxResults: 4, maxTokens: 1500 });
	assert.equal(empty, undefined);

	const thrown = await safeRecallBlock(
		"q",
		async () => {
			throw new Error("Hindsight search 500");
		},
		{ maxResults: 4, maxTokens: 1500 },
	);
	assert.equal(thrown, undefined);

	const timedOut = await safeRecallBlock("q", () => Promise.reject(new DOMException("aborted", "AbortError")), {
		maxResults: 4,
		maxTokens: 1500,
	});
	assert.equal(timedOut, undefined);
});

it("attaches a block request-local as the first text part, idempotently, user messages only", () => {
	const message = user("hello");
	const key = messagePromptKey(message);
	const blocks = new Map([[key, "<dreamwiki_recall>...</dreamwiki_recall>"]]);
	const messages: Message[] = [
		{
			role: "assistant",
			content: [],
			api: "x",
			provider: "p",
			model: "m",
			usage: {} as never,
			stopReason: "stop",
			timestamp: 1,
		} as unknown as Message,
		message,
	];

	const once = attachInjections(messages, blocks);
	const attached = once[1] as UserMessage;
	assert.ok(Array.isArray(attached.content));
	assert.equal(
		(attached.content as { type: string; text: string }[])[0].text,
		"<dreamwiki_recall>...</dreamwiki_recall>",
	);
	assert.equal(once[0], messages[0]); // assistant message untouched

	// Re-attaching the same block does not double-prepend it.
	const twice = attachInjections(once, blocks);
	assert.equal((twice[1] as UserMessage).content.length, (attached.content as unknown[]).length);
});

it("prunes blocks whose user message left the active request", () => {
	const kept = user("kept", 1);
	const gone = user("gone", 2);
	const state: InjectionState = {
		turns: 2,
		blocks: new Map([
			[messagePromptKey(kept), "k"],
			[messagePromptKey(gone), "g"],
		]),
	};
	pruneInjectionBlocks(state, [kept]);
	assert.equal(state.blocks.size, 1);
	assert.ok(state.blocks.has(messagePromptKey(kept)));
});

it("stateFor creates once; resetOnCompaction drops it", () => {
	const states = new Map<string, InjectionState>();
	const a = stateFor(states, "c1");
	assert.equal(stateFor(states, "c1"), a);
	resetOnCompaction(states, "c1");
	assert.notEqual(stateFor(states, "c1"), a);
});

it("userMessageText returns undefined for a request message with no matching committed entry", () => {
	// A synthetic/model-facing message (no original Durable entry) must never become a query.
	assert.equal(userMessageText(user("hi"), []), undefined);
});

it("stripRecallWrapper removes a prior injected block", () => {
	assert.equal(
		stripRecallWrapper("before <dreamwiki_recall>x</dreamwiki_recall> after").trim(),
		"before  after".trim(),
	);
});
