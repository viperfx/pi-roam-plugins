import {
	bool,
	checkValue,
	first,
	int,
	invalid,
	lit,
	method,
	nul,
	obj,
	oneOf,
	PersonId,
	participant,
	type plugin,
	type RequestId,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { Answer, checkMatter, Draft, MAX_REPLY_BYTES, matterFields } from "./matter.ts";

const LIFE = 7 * 86_400_000;
export const DecisionId = str<RequestId>({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
const OriginNumber = str({ pattern: "^[1-9][0-9]{0,15}$" });
const Correlation = str({
	min: 36,
	max: 36,
	pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
});
// Native input is visible to recipients without transcript Read. This random value identifies the input
// to the native answer validator; it is not an address or an answer token.
export const NativeInput = obj({ ...matterFields, correlation: Correlation });
export type NativeInput = Static<typeof NativeInput>;
const TerminalAnswer = obj({ receipt: str({ min: 36, max: 36 }) });
export type TerminalAnswer = Static<typeof TerminalAnswer>;

export function safeId(key: string) {
	const id = Number(key);
	return Number.isSafeInteger(id) && id > 0 && String(id) === key ? id : undefined;
}

export function checkNativeInput(value: unknown): NativeInput {
	if (checkValue(NativeInput, value) !== undefined) throw invalid("args", "Invalid decision request.");
	const input = value as NativeInput;
	checkMatter(input);
	return input;
}

const Revision = int({ min: 0, max: Number.MAX_SAFE_INTEGER });
const Mask = int({ min: 0, max: 63 });
const Address = { session: SessionId, request: DecisionId, conversation: OriginNumber };
const Guard = { revision: Revision, draftRevision: Revision };
const Versions = obj({ ...Guard, busy: bool() });
export type Versions = Static<typeof Versions>;
const Snapshot = obj({ ...Guard, busy: bool(), left: Mask, draft: Draft });
export type Snapshot = Static<typeof Snapshot>;
const Saved = obj({ kind: lit("saved"), snapshot: Snapshot });
const Conflict = obj({ kind: lit("conflict"), snapshot: Snapshot });
const SendResult = union([
	obj({ kind: lit("sent"), snapshot: Snapshot }),
	obj({ kind: lit("settled") }),
	obj({ kind: lit("confirming") }),
	Conflict,
]);
export type SendResult = Static<typeof SendResult>;
export const Send = union([
	obj({ kind: lit("send"), ...Guard, full: bool(), reply: Answer }),
	obj({ kind: lit("skip"), ...Guard }),
]);
export type Send = Static<typeof Send>;
const Delivery = obj({
	request: DecisionId,
	conversation: OriginNumber,
	sequence: int({ min: 1, max: 6 }),
	person: PersonId,
	name: str({ min: 1, max: 200 }),
	// The bounded reply plus JSON-escaped question labels, heading and envelope.
	text: str({ min: 1, max: MAX_REPLY_BYTES + 16_000 }),
});
export type Delivery = Static<typeof Delivery>;

/** Both facets and the page import these contracts. Only the server registers the request and its answer seal. */
export function decisionProtocol(owner: ReturnType<typeof plugin>) {
	const type = owner.request("decision", {
		version: 1,
		input: NativeInput,
		answer: TerminalAnswer,
		title: "Decision request",
		raisedBy: "agents",
		workerRaise: true,
		answeredBy: { atLeast: participant },
		resolve: (input) => {
			checkNativeInput(input);
			return first();
		},
		notice: false,
		lasts: LIFE,
		describe: ({ about }) => about,
		// No registration may accidentally accept direct browser answers. The server supplies a sealed replacement.
		validateAnswer: () => {
			throw invalid("args", "Use the decision form to answer this request.");
		},
	});
	const desk = owner.remote("decision-desk", {
		version: 1,
		params: Address,
		hostAddress: () => Server(),
		admission: obj({}),
		state: { versions: union([Versions, nul()]) },
		methods: {
			read: method(obj({}), Snapshot),
			save: method(obj({ ...Guard, full: bool(), draft: Draft }), union([Saved, Conflict])),
			send: method(Send, SendResult),
		},
		ticks: { answer: { gives: ["versions", "read", "save", "send"] } },
	});
	const delivery = owner.remote("decision-delivery", {
		version: 1,
		params: { session: SessionId },
		hostAddress: ({ session }) => Session({ session }),
		admission: obj({}),
		methods: { deliver: method(Delivery, oneOf("admitted", "placed", "paused", "gone")) },
	});
	return { type, desk, delivery };
}
export type Protocol = ReturnType<typeof decisionProtocol>;
