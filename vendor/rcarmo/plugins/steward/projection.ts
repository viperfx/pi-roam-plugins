import type { Model } from "@earendil-works/pi-roam/v1/worker";
import { type ContinuityCapture, StewardRetry } from "./continuity.ts";
import { LiteralBoundary, type LiteralCursor } from "./literal-boundary.ts";
import {
	type ArgumentString,
	blockText,
	invalidWire,
	MAX_BLOCK_BYTES,
	MAX_REPLY_BLOCKS,
	MAX_REPLY_BYTES,
	projectUsage,
	record,
	type StewardWireEvent,
	stewardWireError,
	toolBlock,
	type WireBlock,
	wireBlockBytes,
} from "./wire.ts";

const MAX_SENSITIVE_VALUES = 256;
const MAX_SENSITIVE_LENGTH = 64 * 1024;
// Even zero-length blocks must not leave an unbounded queue behind a suspicious suffix.
const MAX_PENDING_BLOCKS = 16;

// Every lane includes text/thinking. For tools, track all ordered argument strings, values only,
// keys only, and the complete named traversal. Local opaque IDs and JSON punctuation are not content.
type BlockTextLanes = readonly [all: LiteralCursor, values: LiteralCursor, keys: LiteralCursor, named: LiteralCursor];
type PendingBlock = { readonly block: WireBlock; readonly ends: readonly number[] };

function sensitive(
	values: readonly string[],
	maximum = MAX_SENSITIVE_VALUES,
	lengthLimit = MAX_SENSITIVE_LENGTH,
): string[] {
	const unique = [...new Set(values.filter(Boolean))];
	if (unique.length > maximum || unique.reduce((sum, value) => sum + value.length, 0) > lengthLimit)
		throw invalidWire();
	return unique.sort((a, b) => b.length - a.length);
}

/** An upstream partial is a mutable transport object. Only authoritative complete logical blocks become wire data. */
export class StewardStreamProjection {
	#secrets: readonly string[];
	readonly #continuity: ContinuityCapture;
	readonly #blocks = new Map<number, WireBlock>();
	readonly #arguments = new Map<number, readonly ArgumentString[]>();
	readonly #pending: PendingBlock[] = [];
	#lanes: BlockTextLanes | undefined;
	// Next contiguous completed block to check, not necessarily to publish.
	#next = 0;
	#size = 0;
	#active = false;
	#ended = false;

	constructor({
		secrets,
		capture,
	}: {
		readonly secrets: readonly string[];
		readonly capture: (guard: { forbiddenControl(value: string): boolean }) => ContinuityCapture;
	}) {
		this.#secrets = sensitive(secrets);
		this.#continuity = capture({
			forbiddenControl: (text) => this.#contains(text, this.#secrets),
		});
	}

	/** Upstream request observers may learn effective credentials before the first public block. */
	addSecrets(values: readonly string[]) {
		if (values.length > MAX_SENSITIVE_VALUES) throw invalidWire();
		const secrets = sensitive([...this.#secrets, ...values]);
		if (secrets.length === this.#secrets.length) return;
		// The broker may send start first, but it must describe the dispatch's
		// secret values before any completed block can leave this projection.
		if (this.#blocks.size || this.#ended) throw invalidWire();
		this.#secrets = secrets;
	}

	#contains(text: string, values: readonly string[]) {
		return values.some((value) => text.includes(value));
	}

	#text(value: unknown): string {
		let result = blockText(value);
		const marker = this.#contains("[redacted]", this.#secrets) ? "" : "[redacted]";
		for (const secret of this.#secrets) {
			if (result.includes(secret)) result = result.replaceAll(secret, marker);
			// A very short candidate can inflate the replacement. Never keep an oversized result.
			if (result.length > MAX_BLOCK_BYTES) throw invalidWire();
		}
		return this.#contains(result, this.#secrets) ? "" : blockText(result);
	}

	#tool(source: unknown, pieces: ArgumentString[]): WireBlock {
		const tool = record(source);
		if (!tool || tool.type !== "toolCall" || typeof tool.id !== "string" || tool.argumentsError !== undefined)
			throw invalidWire();
		const id = this.#continuity.toolId(tool.id);
		return toolBlock(
			id,
			tool.name,
			tool.arguments,
			(text) => this.#contains(text, this.#secrets),
			(part) => pieces.push(part),
		);
	}

	#block(source: unknown, pieces: ArgumentString[]): WireBlock {
		const block = record(source);
		if (!block) throw invalidWire();
		if (block.type === "text") return { kind: "text", text: this.#text(block.text) };
		if (block.type === "thinking")
			return { kind: "thinking", text: block.redacted === true ? "" : this.#text(block.thinking) };
		return this.#tool(block, pieces);
	}

	#at(value: unknown): number {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value >= MAX_REPLY_BLOCKS)
			throw invalidWire();
		return value;
	}

	#store(index: number, block: WireBlock, pieces?: readonly ArgumentString[]) {
		const previous = this.#blocks.get(index);
		if (previous) {
			if (JSON.stringify(previous) !== JSON.stringify(block)) throw invalidWire();
			return;
		}
		this.#size += wireBlockBytes(block);
		if (this.#size > MAX_REPLY_BYTES) throw invalidWire();
		this.#blocks.set(index, block);
		if (pieces?.length) this.#arguments.set(index, pieces);
	}

	#drain(final = false): StewardWireEvent[] {
		if (!this.#lanes) {
			const matcher = new LiteralBoundary(this.#secrets);
			this.#lanes = [matcher.cursor(), matcher.cursor(), matcher.cursor(), matcher.cursor()];
		}
		const lanes = this.#lanes;
		const [all, values, keys, named] = lanes;
		const events: StewardWireEvent[] = [];
		// A lane can have no text in a given block (e.g. no argument keys).
		// Hold the entire block if an unresolved suffix in any lane reaches into it.
		const release = (terminal = false) => {
			while (this.#pending.length) {
				const { block, ends } = this.#pending[0]!;
				if (!terminal && lanes.some(({ safeThrough }, index) => safeThrough < ends[index]!)) return;
				this.#pending.shift();
				events.push({ type: "block", block });
			}
		};
		for (let block = this.#blocks.get(this.#next); block; block = this.#blocks.get(this.#next)) {
			if (block.kind === "tool") {
				named.push(block.name);
				for (const piece of this.#arguments.get(this.#next) ?? []) {
					all.push(piece.text);
					named.push(piece.text);
					(piece.kind === "key" ? keys : values).push(piece.text);
				}
			} else {
				for (const lane of lanes) lane.push(block.text);
			}
			this.#arguments.delete(this.#next++);
			this.#pending.push({ block, ends: lanes.map(({ end }) => end) });
			release();
			if (this.#pending.length > MAX_PENDING_BLOCKS) throw invalidWire();
		}
		if (final) release(true);
		return events;
	}

	accept(value: unknown): StewardWireEvent[] {
		try {
			return this.#accept(value);
		} catch (error) {
			this.#ended = true;
			this.#pending.length = 0;
			throw error;
		}
	}

	#accept(value: unknown): StewardWireEvent[] {
		if (this.#ended) throw invalidWire();
		const event = record(value);
		if (!event) throw invalidWire();
		if (event.type === "error") {
			this.#ended = true;
			this.#pending.length = 0;
			return [stewardWireError(event.reason === "aborted")];
		}
		if (event.type === "start") {
			if (this.#active) throw invalidWire();
			this.#active = true;
			return [{ type: "start" }];
		}
		if (!this.#active) throw invalidWire();
		switch (event.type) {
			case "text_start":
			case "text_delta":
			case "thinking_start":
			case "thinking_delta":
			case "toolcall_start":
			case "toolcall_delta":
				// Do not retain or trust the raw chunk or its shared partial. End or done supplies the whole block.
				this.#at(event.contentIndex);
				return [];
			case "text_end":
				this.#store(this.#at(event.contentIndex), { kind: "text", text: this.#text(event.content) });
				return this.#drain();
			case "thinking_end": {
				const index = this.#at(event.contentIndex);
				const content = record(event.partial)?.content;
				const block = Array.isArray(content) ? record(content[index]) : undefined;
				// An opaque/redacted thinking block can be identified only from its block data.
				// If this event doesn't identify it, wait for the terminal snapshot.
				if (block?.type !== "thinking") return [];
				this.#store(index, { kind: "thinking", text: block.redacted === true ? "" : this.#text(event.content) });
				return this.#drain();
			}
			case "toolcall_end": {
				const index = this.#at(event.contentIndex);
				const pieces: ArgumentString[] = [];
				this.#store(index, this.#tool(event.toolCall, pieces), pieces);
				return this.#drain();
			}
			case "done": {
				if (event.reason === "deferred") throw new StewardRetry();
				if (event.reason !== "stop" && event.reason !== "length" && event.reason !== "toolUse") throw invalidWire();
				const message = record(event.message);
				const content = message?.content;
				if (!Array.isArray(content) || content.length > MAX_REPLY_BLOCKS) throw invalidWire();
				if ([...this.#blocks.keys()].some((index) => index >= content.length)) throw invalidWire();
				const ids = new Set<string>();
				for (let index = 0; index < content.length; index++) {
					const pieces: ArgumentString[] = [];
					const block = this.#block(content[index], pieces);
					if (block.kind === "tool") {
						if (ids.has(block.id)) throw invalidWire();
						ids.add(block.id);
					}
					this.#store(index, block, pieces);
				}
				if (event.reason === "length" && ids.size) throw new StewardRetry();
				if ((event.reason === "toolUse") !== ids.size > 0) throw invalidWire();
				// Validate pending literals before retaining a resumable tool round, and never flush a failed response.
				const tail = this.#drain(true);
				const blocks = Array.from({ length: content.length }, (_, index) => this.#blocks.get(index)!);
				const ref = message && event.reason === "toolUse" ? this.#continuity.finish(message, blocks) : undefined;
				this.#ended = true;
				return [
					...tail,
					{ type: "done", reason: event.reason, usage: projectUsage(message?.usage), ...(ref ? { ref } : {}) },
				];
			}
			default:
				throw invalidWire();
		}
	}
}

const count = (value: unknown) =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const amount = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const rates = (input: unknown) => {
	const row = record(input);
	return {
		input: amount(row?.input) ?? 0,
		output: amount(row?.output) ?? 0,
		cacheRead: amount(row?.cacheRead) ?? 0,
		cacheWrite: amount(row?.cacheWrite) ?? 0,
	};
};

/** Only capabilities that the local worker needs. No upstream API, names, routes, headers or opaque options. */
export function projectStewardDefinition(
	definition: unknown,
	{
		model,
		provider,
	}: {
		readonly model: string;
		readonly provider: string;
	},
): Model<"steward"> | undefined {
	const source = record(definition);
	if (!source || (source.type !== undefined && source.type !== "chat")) return undefined;
	const contextWindow = count(source.contextWindow);
	const maxTokens = count(source.maxTokens);
	if (!contextWindow || !maxTokens || !model || model.length > 256 || !model.isWellFormed()) return undefined;
	const input: Model<"steward">["input"] = [];
	if (Array.isArray(source.input)) {
		if (source.input.includes("text")) input.push("text");
		if (source.input.includes("image")) input.push("image");
	}
	if (!input.length) return undefined;
	const cost: Model<"steward">["cost"] = rates(source.cost);
	const costRow = record(source.cost);
	const imageOutput = amount(costRow?.imageOutput);
	if (imageOutput !== undefined) cost.imageOutput = imageOutput;
	if (Array.isArray(costRow?.tiers)) {
		const tiers = costRow.tiers.slice(0, 32).flatMap((raw) => {
			const inputTokensAbove = count(record(raw)?.inputTokensAbove);
			return inputTokensAbove ? [{ ...rates(raw), inputTokensAbove }] : [];
		});
		if (tiers.length) cost.tiers = tiers;
	}
	const thinkingLevelMap: NonNullable<Model<"steward">["thinkingLevelMap"]> = {};
	const map = record(source.thinkingLevelMap);
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		// Retain the public level availability, not its provider's opaque mapping values.
		if (map?.[level] === null) thinkingLevelMap[level] = null;
		else if (typeof map?.[level] === "string") thinkingLevelMap[level] = level;
	}
	const cache = record(source.promptCache);
	const short = count(cache?.short);
	const long = count(cache?.long);
	const limits = record(source.inputLimits);
	const images = record(limits?.images);
	const resize = record(images?.resize);
	return {
		id: model,
		name: model === "auto" ? "Auto" : model,
		api: "steward",
		provider: /^[a-z][a-z0-9.-]{0,99}$/.test(provider) ? provider : "steward",
		baseUrl: "",
		type: "chat",
		input,
		cost,
		reasoning: source.reasoning === true,
		contextWindow,
		maxTokens,
		...(Object.keys(thinkingLevelMap).length ? { thinkingLevelMap } : {}),
		...(short || long ? { promptCache: { ...(short ? { short } : {}), ...(long ? { long } : {}) } } : {}),
		...(limits
			? {
					inputLimits: {
						...(count(limits.maxRequestBytes) ? { maxRequestBytes: count(limits.maxRequestBytes) } : {}),
						...(images
							? {
									images: {
										...(count(images.maxPerMessage) ? { maxPerMessage: count(images.maxPerMessage) } : {}),
										...(count(images.maxPerRequest) ? { maxPerRequest: count(images.maxPerRequest) } : {}),
										...(resize
											? {
													resize: {
														...(count(resize.maxWidth) ? { maxWidth: count(resize.maxWidth) } : {}),
														...(count(resize.maxHeight) ? { maxHeight: count(resize.maxHeight) } : {}),
														...(count(resize.maxBytes) ? { maxBytes: count(resize.maxBytes) } : {}),
														...(typeof resize.jpegQuality === "number" &&
														Number.isFinite(resize.jpegQuality) &&
														resize.jpegQuality > 0 &&
														resize.jpegQuality <= 100
															? { jpegQuality: resize.jpegQuality }
															: {}),
													},
												}
											: {}),
									},
								}
							: {}),
					},
				}
			: {}),
	};
}

/** Auto advertises only capabilities every possible routed model can honour. */
export function projectAutoDefinition(models: readonly Model<"steward">[]): Model<"steward"> | undefined {
	const first = models[0];
	if (!first || !models.every((model) => model.input.includes("text"))) return undefined;
	const { thinkingLevelMap: _thinking, inputLimits: _limits, promptCache: _cache, ...base } = first;
	const input: Model<"steward">["input"] = ["text"];
	if (models.every((model) => model.input.includes("image"))) input.push("image");
	const levelMap: NonNullable<Model<"steward">["thinkingLevelMap"]> = {};
	let reasoning = false;
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		const supported = models.every((model) => {
			if (!model.reasoning) return level === "off";
			const mapped = model.thinkingLevelMap?.[level];
			return mapped !== null && ((level !== "xhigh" && level !== "max") || mapped !== undefined);
		});
		levelMap[level] = supported ? level : null;
		reasoning ||= level !== "off" && supported;
	}
	const minimum = (values: (number | undefined)[]) =>
		values.reduce<number | undefined>(
			(lowest, value) => (value === undefined ? lowest : lowest === undefined ? value : Math.min(lowest, value)),
			undefined,
		);
	const maxRequestBytes = minimum(models.map((model) => model.inputLimits?.maxRequestBytes));
	const maxPerMessage = minimum(models.map((model) => model.inputLimits?.images?.maxPerMessage));
	const maxPerRequest = minimum(models.map((model) => model.inputLimits?.images?.maxPerRequest));
	const maxWidth = minimum(models.map((model) => model.inputLimits?.images?.resize?.maxWidth));
	const maxHeight = minimum(models.map((model) => model.inputLimits?.images?.resize?.maxHeight));
	const maxBytes = minimum(models.map((model) => model.inputLimits?.images?.resize?.maxBytes));
	const jpegQuality = minimum(models.map((model) => model.inputLimits?.images?.resize?.jpegQuality));
	const images =
		input.includes("image") && (maxPerMessage || maxPerRequest || maxWidth || maxHeight || maxBytes || jpegQuality)
			? {
					...(maxPerMessage ? { maxPerMessage } : {}),
					...(maxPerRequest ? { maxPerRequest } : {}),
					...(maxWidth || maxHeight || maxBytes || jpegQuality
						? {
								resize: {
									...(maxWidth ? { maxWidth } : {}),
									...(maxHeight ? { maxHeight } : {}),
									...(maxBytes ? { maxBytes } : {}),
									...(jpegQuality ? { jpegQuality } : {}),
								},
							}
						: {}),
				}
			: undefined;
	return {
		...base,
		input,
		reasoning,
		contextWindow: Math.min(...models.map(({ contextWindow }) => contextWindow)),
		maxTokens: Math.min(...models.map(({ maxTokens }) => maxTokens)),
		...(reasoning ? { thinkingLevelMap: levelMap } : {}),
		...(maxRequestBytes || images
			? { inputLimits: { ...(maxRequestBytes ? { maxRequestBytes } : {}), ...(images ? { images } : {}) } }
			: {}),
	};
}
