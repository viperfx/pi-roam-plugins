import type {
	AssistantMessage,
	AssistantMessageEvent,
	JsonObject,
	JsonValue,
	ToolCall,
	Usage,
} from "@earendil-works/pi-roam/v1/worker";
import { attributedStewardAnswer, routeId } from "./attribution.ts";

export const MAX_BLOCK_BYTES = 256 * 1024;
export const MAX_REPLY_BYTES = 1024 * 1024;
export const MAX_REPLY_BLOCKS = 128;
const MAX_JSON_NODES = 4096;
const MAX_JSON_DEPTH = 20;
const ID = /^[A-Za-z0-9._:|-]{1,256}$/;
const NAME = /^[A-Za-z0-9_.-]{1,256}$/;

export type WireBlock =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "thinking"; readonly text: string }
	| { readonly kind: "tool"; readonly id: string; readonly name: string; readonly args: JsonObject };
export type StewardWireEvent =
	| { readonly type: "start"; readonly routedTo?: string }
	| { readonly type: "block"; readonly block: WireBlock }
	| {
			readonly type: "done";
			readonly reason: "stop" | "length" | "toolUse";
			readonly usage: Usage;
			readonly ref?: string;
	  }
	| { readonly type: "error"; readonly reason: "aborted" | "error" | "retry" | "invalid-response" };

export function isContinuityRef(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

export const stewardWireError = (aborted: boolean): Extract<StewardWireEvent, { type: "error" }> => ({
	type: "error",
	reason: aborted ? "aborted" : "error",
});
export const retryWireError = (): Extract<StewardWireEvent, { type: "error" }> => ({ type: "error", reason: "retry" });
export const invalidWireError = (): Extract<StewardWireEvent, { type: "error" }> => ({
	type: "error",
	reason: "invalid-response",
});
export const INVALID_WIRE_MESSAGE = "Steward: could not safely read the model response";
export class InvalidStewardWire extends Error {
	constructor() {
		super(INVALID_WIRE_MESSAGE);
	}
}
export const invalidWire = () => new InvalidStewardWire();

// Pi Durable classifies retries using fixed text patterns in pi-ai. Keep the
// transient transport wording only for unclassified upstream failures, never
// for a deterministic public-protocol or continuity refusal.
const ERROR_MESSAGES = {
	aborted: "Steward: request aborted",
	error: "Steward: upstream request failed",
	retry: "Steward: this tool round could not be continued safely. Start a new turn and retry.",
	"invalid-response": INVALID_WIRE_MESSAGE,
} satisfies Record<Extract<StewardWireEvent, { type: "error" }>["reason"], string>;

export function record(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const proto: unknown = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null) return value as Record<string, unknown>;
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;
export function blockText(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length > MAX_BLOCK_BYTES ||
		bytes(value) > MAX_BLOCK_BYTES ||
		!value.isWellFormed()
	)
		throw invalidWire();
	return value;
}

export type ArgumentString = { readonly kind: "key" | "value"; readonly text: string };

/** A tool call's JSON must reach the tool unchanged. Refuse unsafe literals rather than editing them. */
export function toolArguments(
	value: unknown,
	forbidden?: (text: string) => boolean,
	onString?: (piece: ArgumentString) => void,
): JsonObject {
	let nodes = 0;
	let size = 0;
	const strings = forbidden ? { all: [] as string[], key: [] as string[], value: [] as string[] } : undefined;
	const addText = (text: string, kind: ArgumentString["kind"]) => {
		if (text.length > MAX_BLOCK_BYTES || !text.isWellFormed() || forbidden?.(text)) throw invalidWire();
		size += bytes(text);
		if (size > MAX_BLOCK_BYTES) throw invalidWire();
		strings?.all.push(text);
		strings?.[kind].push(text);
		onString?.({ kind, text });
	};
	const visitObject = (source: Record<string, unknown>, depth: number): JsonObject => {
		const keys = Object.keys(source);
		if (keys.length > MAX_JSON_NODES) throw invalidWire();
		const result: Record<string, JsonValue> = {};
		for (const key of keys) {
			if (key === "__proto__" || key === "constructor" || key === "prototype") throw invalidWire();
			addText(key, "key");
			result[key] = visit(source[key], depth + 1);
		}
		return result;
	};
	const visit = (item: unknown, depth: number): JsonValue => {
		if (++nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) throw invalidWire();
		if (typeof item === "string") {
			addText(item, "value");
			return item;
		}
		if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) {
			addText(JSON.stringify(item), "value");
			return item;
		}
		if (Array.isArray(item)) {
			if (item.length > MAX_JSON_NODES) throw invalidWire();
			return Array.from(item, (child: unknown) => visit(child, depth + 1));
		}
		const source = record(item);
		if (!source) throw invalidWire();
		return visitObject(source, depth);
	};
	const source = record(value);
	if (!source) throw invalidWire();
	const output = visitObject(source, 0);
	// Quotes, escapes, punctuation and numbers also count toward the fixed wire limit.
	if (bytes(JSON.stringify(output)) > MAX_BLOCK_BYTES) throw invalidWire();
	// Object labels between values (and values between keys) are not a safe separator.
	// These are ordered literal joins, not decoding or arbitrary rearrangement.
	if (forbidden && strings && Object.values(strings).some((pieces) => pieces.length > 1 && forbidden(pieces.join(""))))
		throw invalidWire();
	return output;
}

export function toolBlock(
	id: unknown,
	name: unknown,
	args: unknown,
	reject?: (text: string) => boolean,
	onString?: (piece: ArgumentString) => void,
): WireBlock {
	if (
		typeof id !== "string" ||
		!ID.test(id) ||
		typeof name !== "string" ||
		!NAME.test(name) ||
		reject?.(id) ||
		reject?.(name)
	)
		throw invalidWire();
	return { kind: "tool", id, name, args: toolArguments(args, reject, onString) };
}

export const emptyUsage = (): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const NUMERIC_USAGE = [
	"input",
	"output",
	"cacheRead",
	"cacheWrite",
	"totalTokens",
	"cacheWrite1h",
	"reasoning",
	"imageOutput",
] as const;
const NUMERIC_COST = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;
const number = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
function exact(value: Record<string, unknown>, keys: readonly string[]) {
	if (Object.keys(value).some((key) => !keys.includes(key))) throw invalidWire();
}

/** Usage is numbers (and one standard boolean), never provider accounting metadata. */
export function projectUsage(value: unknown, strict = false): Usage {
	const usage = emptyUsage();
	const source = record(value);
	const cost = record(source?.cost);
	if (strict) {
		if (!source || !cost) throw invalidWire();
		exact(source, [...NUMERIC_USAGE, "cost"]);
		exact(cost, [...NUMERIC_COST, "totalFromProvider"]);
	}
	for (const key of NUMERIC_USAGE) {
		const amount = number(source?.[key]);
		if (strict && amount === undefined && (key in usage || source?.[key] !== undefined)) throw invalidWire();
		if (amount !== undefined) usage[key] = amount;
	}
	for (const key of NUMERIC_COST) {
		const amount = number(cost?.[key]);
		if (strict && amount === undefined) throw invalidWire();
		if (amount !== undefined) usage.cost[key] = amount;
	}
	if (typeof cost?.totalFromProvider === "boolean") usage.cost.totalFromProvider = cost.totalFromProvider;
	else if (strict && cost?.totalFromProvider !== undefined) throw invalidWire();
	return usage;
}

/** Decode rather than cast at the worker boundary. This rejects unknown variants and fields. */
export function readStewardEvent(value: unknown): StewardWireEvent {
	const event = record(value);
	if (!event) throw invalidWire();
	switch (event.type) {
		case "start":
			exact(event, ["type", "routedTo"]);
			if (event.routedTo !== undefined && (!routeId(event.routedTo) || event.routedTo === "auto"))
				throw invalidWire();
			return { type: "start", ...(event.routedTo ? { routedTo: event.routedTo } : {}) };
		case "block": {
			exact(event, ["type", "block"]);
			const block = record(event.block);
			if (!block) throw invalidWire();
			if (block.kind === "text" || block.kind === "thinking") {
				exact(block, ["kind", "text"]);
				return { type: "block", block: { kind: block.kind, text: blockText(block.text) } };
			}
			if (block.kind !== "tool" || !isContinuityRef(block.id)) throw invalidWire();
			exact(block, ["kind", "id", "name", "args"]);
			return { type: "block", block: toolBlock(block.id, block.name, block.args) };
		}
		case "done":
			exact(event, ["type", "reason", "usage", "ref"]);
			if (event.reason !== "stop" && event.reason !== "length" && event.reason !== "toolUse") throw invalidWire();
			if (event.ref !== undefined && !isContinuityRef(event.ref)) throw invalidWire();
			return {
				type: "done",
				reason: event.reason,
				usage: projectUsage(event.usage, true),
				...(event.ref ? { ref: event.ref } : {}),
			};
		case "error":
			exact(event, ["type", "reason"]);
			if (event.reason === "retry") return retryWireError();
			if (event.reason === "invalid-response") return invalidWireError();
			if (event.reason !== "aborted" && event.reason !== "error") throw invalidWire();
			return stewardWireError(event.reason === "aborted");
		default:
			throw invalidWire();
	}
}

export function wireBlockBytes(block: WireBlock) {
	return bytes(JSON.stringify(block));
}

/** Rebuild pi-ai events from projected blocks; never copy raw partials, terminal messages or provider diagnostics. */
export class StewardWorkerStream {
	readonly #identity: Pick<AssistantMessage, "api" | "provider" | "model">;
	readonly #emit: (event: AssistantMessageEvent) => void;
	#backend?: string;
	readonly #content: AssistantMessage["content"] = [];
	readonly #ids = new Set<string>();
	readonly #at = Date.now();
	#started = false;
	#ended = false;
	#bytes = 0;

	constructor(
		identity: Pick<AssistantMessage, "api" | "provider" | "model">,
		emit: (event: AssistantMessageEvent) => void,
	) {
		this.#identity = identity;
		this.#emit = emit;
	}

	#message(stopReason: AssistantMessage["stopReason"] = "pending", usage = emptyUsage()): AssistantMessage {
		return {
			role: "assistant",
			api: this.#identity.api,
			provider: this.#identity.provider,
			model: this.#identity.model,
			...(stopReason === "pending" && this.#backend ? { responseModel: this.#backend } : {}),
			content: [...this.#content],
			stopReason,
			usage,
			timestamp: this.#at,
		};
	}

	accept(value: unknown): boolean {
		if (this.#ended) throw invalidWire();
		const event = readStewardEvent(value);
		if (event.type === "error") {
			this.#ended = true;
			const reason = event.reason === "aborted" ? "aborted" : "error";
			this.#emit({
				type: "error",
				reason,
				error: {
					...this.#message(reason),
					content: [],
					errorMessage: ERROR_MESSAGES[event.reason],
				},
			});
			return true;
		}
		if (event.type === "start") {
			if (this.#started) throw invalidWire();
			this.#started = true;
			if (this.#identity.model === "auto") this.#backend = event.routedTo;
			this.#emit({ type: "start", partial: this.#message() });
			return false;
		}
		if (!this.#started) throw invalidWire();
		if (event.type === "done") {
			if ((event.reason === "toolUse") !== this.#ids.size > 0 && event.reason !== "length") throw invalidWire();
			this.#ended = true;
			const answer = {
				...this.#message(event.reason, event.usage),
				...(event.ref ? { responseId: event.ref } : {}),
			};
			this.#emit({
				type: "done",
				reason: event.reason,
				message: this.#backend ? attributedStewardAnswer(answer, this.#backend) : answer,
			});
			return true;
		}
		const block = event.block;
		const contentIndex = this.#content.length;
		this.#bytes += wireBlockBytes(block);
		if (contentIndex >= MAX_REPLY_BLOCKS || this.#bytes > MAX_REPLY_BYTES) throw invalidWire();
		if (block.kind === "tool") {
			if (this.#ids.has(block.id)) throw invalidWire();
			this.#ids.add(block.id);
			const toolCall: ToolCall = { type: "toolCall", id: block.id, name: block.name, arguments: block.args };
			this.#content.push({ ...toolCall, arguments: {} });
			this.#emit({ type: "toolcall_start", contentIndex, partial: this.#message() });
			this.#content[contentIndex] = toolCall;
			this.#emit({ type: "toolcall_end", contentIndex, toolCall, partial: this.#message() });
		} else if (block.kind === "text") {
			this.#content.push({ type: "text", text: "" });
			this.#emit({ type: "text_start", contentIndex, partial: this.#message() });
			this.#content[contentIndex] = { type: "text", text: block.text };
			if (block.text) this.#emit({ type: "text_delta", contentIndex, delta: block.text, partial: this.#message() });
			this.#emit({ type: "text_end", contentIndex, content: block.text, partial: this.#message() });
		} else {
			this.#content.push({ type: "thinking", thinking: "" });
			this.#emit({ type: "thinking_start", contentIndex, partial: this.#message() });
			this.#content[contentIndex] = { type: "thinking", thinking: block.text };
			if (block.text)
				this.#emit({ type: "thinking_delta", contentIndex, delta: block.text, partial: this.#message() });
			this.#emit({ type: "thinking_end", contentIndex, content: block.text, partial: this.#message() });
		}
		return false;
	}
}
