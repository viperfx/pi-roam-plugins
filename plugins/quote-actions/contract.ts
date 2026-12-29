// The Quote Actions plugin's data contract: the "citation" mention type and the pure helpers both the page and the
// worker share. A citation is a passage a person highlighted in an assistant message, with an optional comment; it
// rides in the composer as an inline mention chip and reaches the agent as that mention's expansion.
// Data only: every facet imports it (no React, no worker, no page).

import {
	arr,
	EpochMs,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Session,
	SessionId,
	type Static,
	str,
	union,
	whileFollowed,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { defineMentionType } from "@earendil-works/pi-roam/v1/mentions";
import { SendPart, WhenBusy } from "@earendil-works/pi-roam/v1/sessions";
import { quoteActionsPlugin } from "./plugin.ts";

/** The longest quoted passage a citation carries (one answer's selection; kept well within a mention's budget). */
const QUOTE_MAX = 20_000;
/** The longest comment a person writes on a citation. */
const COMMENT_MAX = 4_000;

/**
 * What a citation names: a stable id (`cid`, used to find and replace its chip while editing), the quoted passage, the
 * person's comment (empty when they wrote none) and, when known, the transcript row it was taken from (`source`). A
 * stored format: it only grows by optional fields.
 */
export const CitationSubject = obj({
	cid: str({ min: 1, max: 64 }),
	quote: str({ max: QUOTE_MAX }),
	comment: str({ max: COMMENT_MAX }),
	source: opt(str({ max: 256 })),
});

/** What a citation names (see `CitationSubject`). */
export type CitationSubject = Static<typeof CitationSubject>;

/** The citation mention type (`viperfx.quote-actions.citation`): a highlighted passage with a comment. */
export const CitationMention = defineMentionType(quoteActionsPlugin.id("citation"), CitationSubject);

/** The longest chip label (what the pill shows): a comment or a quote's start, cut to this many characters. */
export const LABEL_CHARACTERS = 80;

/** `text` as one line, collapsed whitespace, cut after `max` characters with an ellipsis. */
export function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return [...line].length <= max ? line : `${[...line].slice(0, max).join("")}…`;
}

/**
 * The expansion the agent reads for a citation: the quoted passage as a Markdown blockquote and the person's comment
 * (or that they wrote none). The page never shows this; it goes to the agent only.
 */
export function citationExpansionText(subject: CitationSubject): string {
	const quoted = subject.quote
		.trim()
		.split("\n")
		.map((line) => (line === "" ? ">" : `> ${line}`))
		.join("\n");
	const comment = subject.comment.trim();
	const note = comment === "" ? "They added no comment." : `Their comment on it: ${comment}`;
	return `A passage the person highlighted in your earlier message and wants you to address:\n\n${quoted}\n\n${note}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Side chat: conversations of the same session that the main chat never sees (ported from pedroklein.adhd, side-chat
// slice only).
// ---------------------------------------------------------------------------------------------------------------------

/** What a side chat starts with: what was said in the main chat, or nothing. */
export const StartWith = oneOf("chat", "nothing");

/** What a side chat starts with (see `StartWith`). */
export type StartWith = Static<typeof StartWith>;

const SideChatState = obj({
	conversation: ConversationKey,
	question: str(),
	startWith: StartWith,
	askedAt: EpochMs,
	answeredAt: union([EpochMs, nul()]),
	seen: union([EpochMs, nul()]),
});

/** One side chat: its first question, when it was last asked and answered, and the answer its person last saw. */
export type SideChat = Static<typeof SideChatState>;

const Ask = obj({
	/** The side chat to ask in, or what a new one starts with. */
	to: union([obj({ conversation: ConversationKey }), obj({ startWith: StartWith })]),
	parts: arr(SendPart, { min: 1, max: 1000 }),
	whenBusy: WhenBusy,
	requestId: str({ min: 1, max: 200 }),
});

/** A question to a side chat, or to a new one. */
export type Ask = Static<typeof Ask>;

const Written = union([obj({ text: str() }), obj({ error: str() })]);

/** What the model wrote from a side chat, or why there is nothing. */
export type Written = Static<typeof Written>;

const Which = { conversation: ConversationKey };

/** The caller's own side chats of a session. */
export const SideChats = quoteActionsPlugin.remote("side-chats", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { chats: whileFollowed(arr(SideChatState)) },
	methods: {
		ask: method(Ask, obj(Which)),
		see: method(obj(Which), nul()),
		forget: method(obj(Which), nul()),
		/** The brief for a session that does what `answer` suggests. */
		brief: method(obj({ ...Which, answer: str({ min: 1 }) }), Written),
		/** What the main chat should know of the side chat. */
		summary: method(obj(Which), Written),
	},
	ticks: { send: { gives: ["chats", "ask", "see", "forget", "brief", "summary"] } },
});

/** Tells a side chat what happened in the main chat, up to `at`. */
export const News = quoteActionsPlugin.entry<{ readonly at: number }>("news");
