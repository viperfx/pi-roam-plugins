// Request-local recall injection: the pure state machine behind the worker's `beforeRequest` hook. It remembers the
// exact block that reached each user turn and re-attaches it while that turn stays in the active request — never
// writing anything to history. Ported in shape from ubuntu.hindsight's `src/inject.ts`, trimmed to the knowledge-bank
// recall case: no reflect/pages/roster, one block per queried user turn, cadence-gated and compaction-reset.

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { INPUT_ENTRY, inputAuthor, inputChat, inputMentions, saidParts } from "@earendil-works/pi-roam/v1/harness";
import type { ContextEdit, EntryId, EntryRecord, Message, UserMessage } from "@earendil-works/pi-roam/v1/worker";
import { type BuildBlockOptions, buildRecallBlock } from "./recall-block.ts";
import type { RecallResult } from "./recall-client.ts";

/**
 * Run a recall query and build its block, failing OPEN: any error, timeout, or empty result yields `undefined` (inject
 * nothing) so a recall failure never blocks or alters the turn. The `search` closure already carries the bearer token,
 * server URL and budget; this just wraps the call so the whole query+format path has one fail-open boundary.
 */
export async function safeRecallBlock(
	query: string,
	search: (query: string) => Promise<readonly RecallResult[]>,
	options: BuildBlockOptions,
): Promise<string | undefined> {
	try {
		return buildRecallBlock(await search(query), options);
	} catch {
		return undefined;
	}
}

/** Per-conversation injection state: which user turns we have blocks for, and the cadence bookkeeping. */
export interface InjectionState {
	/** User turns seen so far in this conversation (since the last compaction reset). */
	turns: number;
	/** Prompt key of the most recent user message, to detect a genuinely new turn. */
	lastPromptKey?: string;
	/** The turn number of the last recall query, for the `everyTurns` cadence. */
	injectedAtTurn?: number;
	/** Blocks by user-message prompt key; re-attached while that message is in the active request. */
	blocks: Map<string, string>;
}

export function stateFor<Id>(states: Map<Id, InjectionState>, id: Id): InjectionState {
	let state = states.get(id);
	if (!state) {
		state = { turns: 0, blocks: new Map() };
		states.set(id, state);
	}
	return state;
}

/** Drop a conversation's state on compaction: the new, summarized context starts recall afresh. */
export function resetOnCompaction<Id>(states: Map<Id, InjectionState>, id: Id): void {
	states.delete(id);
}

/**
 * Whether to run a recall query for `turn`: the first query of a conversation always runs; after that, only when
 * `everyTurns > 0` and at least that many turns have passed since the last query. `everyTurns: 0` therefore means
 * "first turn of a conversation and after each compaction only". Pure, so the cadence is unit-testable.
 */
export function shouldRequery(
	state: Pick<InjectionState, "injectedAtTurn">,
	turn: number,
	everyTurns: number,
): boolean {
	if (state.injectedAtTurn === undefined) return true;
	return everyTurns > 0 && turn - state.injectedAtTurn >= everyTurns;
}

/** Local prefix identity only; the model-facing content is never used as the retrieval query. */
export function messagePromptKey({ content, timestamp }: UserMessage): string {
	return `${createHash("sha256").update(JSON.stringify(content)).digest("hex")}:${timestamp}`;
}

/** Strip any `<dreamwiki_recall>` wrapper a prior injection might have left, so it is never fed back as a query. */
export function stripRecallWrapper(text: string): string {
	return text.replace(/<dreamwiki_recall\b[^>]*>[\s\S]*?<\/dreamwiki_recall\s*>/gi, "");
}

function originalInputText(entry: EntryRecord): string | undefined {
	if (entry.kind !== INPUT_ENTRY || entry.head !== undefined || !entry.data) return undefined;
	const message = entry.model?.length === 1 ? entry.model[0] : undefined;
	if (message?.role !== "user" || typeof message.content === "string") return undefined;
	const mentions = inputMentions(entry);
	if (!Array.isArray(mentions)) return undefined;
	let expected = inputChat(entry) === undefined ? 2 : 3; // sender, optional digest, one said block
	for (const mention of mentions) {
		if (!Number.isSafeInteger(mention?.blocks) || mention.blocks < 0) return undefined;
		expected += mention.blocks;
	}
	if (message.content.length !== expected) return undefined;
	const said = saidParts(message.content, entry)[0];
	return said?.type === "text" ? stripRecallWrapper(said.text).trim() || undefined : undefined;
}

/** A person's said block from the original committed entry, never from a replacement or the model-facing request. */
function saidUserText(entry: EntryRecord): string | undefined {
	return entry.kind === INPUT_ENTRY && entry.data && inputAuthor(entry)?.kind === "person"
		? originalInputText(entry)
		: undefined;
}

/**
 * The real person-typed text behind the latest request user `message`, matched against a newest-first page of original
 * Durable entries. Returns `undefined` when the request message is synthetic, rewritten by another hook, or has no
 * readable original entry in the page — so a recall query is never built from model-facing content alone. Ported from
 * ubuntu.hindsight's `userMessageText` (person source only).
 */
export function userMessageText(message: UserMessage, recent: readonly EntryRecord[]): string | undefined {
	const head = recent.find((entry) => entry.head !== undefined)?.head;
	const edits = new Map<EntryId, ContextEdit>();
	for (const entry of recent) {
		if (head !== undefined && entry.id < head) break;
		for (const edit of (entry.edits ?? []).toReversed()) if (!edits.has(edit.target)) edits.set(edit.target, edit);
	}
	for (const entry of recent) {
		if (head !== undefined && entry.id < head) break;
		if (entry.head !== undefined) continue;
		const edit = edits.get(entry.id);
		if (edit?.action === "omit") continue;
		if (edit?.action === "replace") {
			if (edit.messages.some(({ role }) => role === "user")) return undefined;
			continue;
		}
		const original = entry.model?.findLast(({ role }) => role === "user");
		if (!original) continue;
		if (original.timestamp === message.timestamp && isDeepStrictEqual(original.content, message.content)) {
			return saidUserText(entry);
		}
		break;
	}
	return undefined;
}

/** Prepend each remembered block to its user message, request-local; unchanged messages pass through untouched. */
export function attachInjections(messages: readonly Message[], blocks: ReadonlyMap<string, string>): Message[] {
	return messages.map((message): Message => {
		if (message.role !== "user") return message;
		const block = blocks.get(messagePromptKey(message));
		if (!block) return message;
		const parts =
			typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
		if (parts[0]?.type === "text" && parts[0].text === block) return message;
		return { ...message, content: [{ type: "text", text: block }, ...parts] };
	});
}

/** Forget blocks whose user messages have left the active request (compaction, edits, truncation). */
export function pruneInjectionBlocks(state: InjectionState, messages: readonly Message[]): void {
	if (state.blocks.size === 0) return;
	const active = new Set(messages.filter((message) => message.role === "user").map(messagePromptKey));
	for (const key of state.blocks.keys()) if (!active.has(key)) state.blocks.delete(key);
}
