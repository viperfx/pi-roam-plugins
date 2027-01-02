import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import type { StewardTranscript } from "./transcript.ts";
import {
	blockText,
	invalidWire,
	isContinuityRef,
	MAX_REPLY_BLOCKS,
	MAX_REPLY_BYTES,
	record,
	toolBlock,
	type WireBlock,
	wireBlockBytes,
} from "./wire.ts";

const TTL = 60 * 60 * 1000;
const MAX_ENTRIES = 256;

// The released host attests a session but not the conversation making a model request.
// A pin selects an already-authorized route for public content. It never grants access
// to response handles, provider signatures or any other private conversation state.
export type PinOwner = {
	readonly session: string;
	readonly steward: string;
	readonly revision: number;
	readonly upstream: string;
};
export type ContinuityScope = PinOwner &
	Pick<AssistantMessage, "api" | "provider" | "model"> & {
		readonly requestedModel: string;
		readonly binding?: string;
	};
export type ContinuityCapture = {
	toolId(rawId: string): string;
	finish(raw: Record<string, unknown>, blocks: readonly WireBlock[]): string;
};

type Pin = {
	readonly scope: ContinuityScope;
	readonly until: number;
	readonly digest: string;
};

export class StewardRetry extends Error {
	constructor() {
		super("Steward: start a new turn and retry the tool round");
	}
}

const bindingKey = randomBytes(32);
/** Fingerprint the trusted definition without retaining its route, settings or auth inputs. */
export function publicRouteBinding(definition: unknown): string | undefined {
	try {
		const inputs = JSON.stringify(definition);
		if (inputs === undefined || Buffer.byteLength(inputs) > 1024 * 1024) return undefined;
		return createHmac("sha256", bindingKey).update(inputs).digest("hex");
	} catch {
		return undefined;
	}
}

const publicDigest = (blocks: readonly WireBlock[]) =>
	createHash("sha256").update(JSON.stringify(blocks)).digest("hex");
function sameOwner(a: PinOwner, b: PinOwner) {
	return a.session === b.session && a.steward === b.steward && a.revision === b.revision && a.upstream === b.upstream;
}

function localId(reject: (value: string) => boolean, available: (value: string) => boolean) {
	for (let i = 0; i < 32; i++) {
		const id = randomUUID();
		if (!reject(id) && available(id)) return id;
	}
	throw invalidWire();
}

function publicBlocks(content: unknown): WireBlock[] {
	if (!Array.isArray(content) || content.length > MAX_REPLY_BLOCKS) throw invalidWire();
	let size = 0;
	const blocks: WireBlock[] = [];
	for (const value of content) {
		const raw = record(value);
		if (!raw) throw invalidWire();
		const block =
			raw.type === "text"
				? { kind: "text" as const, text: blockText(raw.text) }
				: raw.type === "thinking"
					? { kind: "thinking" as const, text: blockText(raw.thinking) }
					: raw.type === "toolCall"
						? toolBlock(raw.id, raw.name, raw.arguments)
						: undefined;
		if (!block) throw invalidWire();
		size += wireBlockBytes(block);
		if (size > MAX_REPLY_BYTES) throw invalidWire();
		blocks.push(block);
	}
	return blocks;
}

// Replay the SDK's portable tool exchange. A signature, namespace or
// adapter-specific extension is not a reason to block the public tool pair.
// Never retain or resend native continuation state from another conversation.
/** A caller's assistant history is input, not an authority for native identities or opaque fields. */
export function publicProviderTranscript<T extends StewardTranscript>(context: T): T {
	return {
		...context,
		messages: context.messages.map((message): typeof message => {
			if (message.role !== "assistant") return message;
			const content = publicBlocks(message.content).map((block): AssistantMessage["content"][number] => {
				if (block.kind === "text") return { type: "text", text: block.text };
				if (block.kind === "thinking") return { type: "thinking", thinking: block.text };
				return { type: "toolCall", id: block.id, name: block.name, arguments: block.args };
			});
			return {
				role: "assistant",
				content,
				api: "steward",
				provider: "steward",
				model: "steward",
				usage: message.usage,
				stopReason: message.stopReason,
				timestamp: message.timestamp,
			};
		}),
	};
}

export class StewardContinuity {
	readonly #entries = new Map<string, Pin>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	sweep() {
		const now = this.#now();
		for (const [key, pin] of this.#entries) if (pin.until <= now) this.#entries.delete(key);
	}

	discard(steward: string, session?: string) {
		for (const [key, { scope }] of this.#entries) {
			if (scope.steward === steward && (session === undefined || scope.session === session))
				this.#entries.delete(key);
		}
	}

	close() {
		this.#entries.clear();
	}

	capture(
		scope: ContinuityScope,
		{ forbiddenControl }: { readonly forbiddenControl: (value: string) => boolean },
	): ContinuityCapture {
		// The raw ID map only lives in this stream. It is not put in a pin or used
		// to reconstruct a provider request later. Only the replacement IDs need
		// the public redaction guard; a raw ID is never emitted.
		const toolIds = new Map<string, string>();
		const local = new Set<string>();
		return {
			toolId: (rawId) => {
				if (
					!rawId ||
					rawId.length > 1024 ||
					!rawId.isWellFormed() ||
					Array.from(rawId).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
				)
					throw invalidWire();
				const known = toolIds.get(rawId);
				if (known) return known;
				if (toolIds.size >= MAX_REPLY_BLOCKS) throw invalidWire();
				const id = localId(forbiddenControl, (candidate) => !local.has(candidate));
				local.add(id);
				toolIds.set(rawId, id);
				return id;
			},
			finish: (raw, blocks) => {
				if (!scope.binding || raw.api !== scope.api || raw.model !== scope.model || !Array.isArray(raw.content))
					throw new StewardRetry();
				this.sweep();
				while (this.#entries.size >= MAX_ENTRIES) {
					const oldest = this.#entries.keys().next().value;
					if (oldest === undefined) throw invalidWire();
					this.#entries.delete(oldest);
				}
				const ref = localId(
					forbiddenControl,
					(candidate) => !this.#entries.has(candidate) && !local.has(candidate),
				);
				this.#entries.set(ref, { scope: { ...scope }, until: this.#now() + TTL, digest: publicDigest(blocks) });
				return ref;
			},
		};
	}

	/** The tail after the most recent user turn is the only possible active round. */
	lookup(
		owner: PinOwner,
		model: string,
		context: StewardTranscript,
		requirePin: boolean,
	): ContinuityScope | undefined {
		this.sweep();
		const results = new Map<string, string>();
		for (let index = context.messages.length - 1; index >= 0; index--) {
			const message = context.messages[index]!;
			if (message.role === "system") continue;
			if (message.role === "toolResult") {
				if (results.size >= MAX_REPLY_BLOCKS || results.has(message.toolCallId)) throw new StewardRetry();
				results.set(message.toolCallId, message.toolName);
				continue;
			}
			if (message.role !== "assistant") break;
			const blocks = publicBlocks(message.content);
			const calls = blocks.filter((block) => block.kind === "tool");
			if (message.api !== "steward") break;
			if (!calls.length && !results.size) return undefined;
			const ref = message.responseId;
			const pin = isContinuityRef(ref) ? this.#entries.get(ref) : undefined;
			if (
				!pin ||
				!sameOwner(pin.scope, owner) ||
				pin.scope.requestedModel !== model ||
				model !== message.model ||
				calls.length !== results.size ||
				calls.some((call) => results.get(call.id) !== call.name) ||
				pin.digest !== publicDigest(blocks)
			)
				throw new StewardRetry();
			return pin.scope;
		}
		if (requirePin && results.size) throw new StewardRetry();
		return undefined;
	}

	assertBinding(pin: ContinuityScope, current: ContinuityScope) {
		if (
			!sameOwner(pin, current) ||
			!pin.binding ||
			pin.binding !== current.binding ||
			pin.api !== current.api ||
			pin.provider !== current.provider ||
			pin.model !== current.model ||
			pin.requestedModel !== current.requestedModel
		)
			throw new StewardRetry();
	}
}
