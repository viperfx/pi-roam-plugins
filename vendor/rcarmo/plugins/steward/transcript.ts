import type { Tool, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { jsonBytes, MAX_CONTEXT_BYTES } from "./proxy.ts";
import { isContinuityRef, projectUsage, record, toolArguments } from "./wire.ts";

/** Pi's provider-facing transcript carries prompt text and tools in system messages. */
export type StewardTranscript = Pick<TranscriptContext, "messages">;

export function boundedTranscript(context: TranscriptContext): StewardTranscript {
	const transcript = { messages: context.messages };
	const bytes = jsonBytes(transcript);
	if (bytes < 0 || bytes > MAX_CONTEXT_BYTES)
		throw new Error("Steward: request transcript is not JSON or exceeds the size limit");
	return transcript;
}

const invalid = () => new Error("Steward: invalid public transcript");
type Message = StewardTranscript["messages"][number];
const text = (value: unknown, limit = MAX_CONTEXT_BYTES) => {
	if (typeof value !== "string" || value.length > limit || !value.isWellFormed()) throw invalid();
	return value;
};
const name = (value: unknown) => {
	const id = text(value, 256);
	if (!id || Array.from(id).some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)) throw invalid();
	return id;
};
const array = (value: unknown, limit = 512): unknown[] => {
	if (!Array.isArray(value) || value.length > limit) throw invalid();
	return value;
};
const object = (value: unknown) => {
	const parsed = record(value);
	if (!parsed) throw invalid();
	return parsed;
};
const textBlock = (value: unknown) => {
	const block = object(value);
	if (block.type !== "text") throw invalid();
	return { type: "text" as const, text: text(block.text) };
};
const inputBlock = (value: unknown) => {
	const block = object(value);
	if (block.type !== "image") return textBlock(block);
	const mimeType = text(block.mimeType, 64);
	if (!/^image\/[a-z\d.+-]+$/i.test(mimeType)) throw invalid();
	return { type: "image" as const, mimeType, data: text(block.data) };
};

function toolSampling(value: unknown): Tool["constrainedSampling"] {
	if (value === undefined || value === false) return value;
	const input = object(value);
	if (input.type === "json_schema" && (input.strict === "prefer" || input.strict === "require"))
		return { type: "json_schema" as const, strict: input.strict };
	if (input.type !== "grammar") throw invalid();
	const variants = object(input.variants);
	return {
		type: "grammar" as const,
		variants: {
			...(variants.openai_lark === undefined ? {} : { openai_lark: text(variants.openai_lark, 65_536) }),
			...(variants.openai_regex === undefined ? {} : { openai_regex: text(variants.openai_regex, 65_536) }),
		},
	};
}

function assistantBlock(value: unknown) {
	const block = object(value);
	if (block.type === "thinking") return { type: "thinking" as const, thinking: text(block.thinking) };
	if (block.type === "toolCall")
		return {
			type: "toolCall" as const,
			id: name(block.id),
			name: name(block.name),
			arguments: toolArguments(block.arguments),
		};
	return textBlock(block);
}

/** Validate and project the worker's public input. Provider-native controls,
 * diagnostics and tool execution metadata are never part of a replay request. */
export function readStewardTranscript(value: unknown): StewardTranscript {
	const size = jsonBytes(value);
	if (size < 0 || size > MAX_CONTEXT_BYTES) throw invalid();
	const { messages } = object(value);
	return {
		messages: array(messages, 4096).map((value): Message => {
			const raw = object(value);
			const timestamp = raw.timestamp;
			if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp < 0) throw invalid();
			switch (raw.role) {
				case "system": {
					const sections = raw.sections === undefined ? undefined : object(raw.sections);
					const toolsAdded =
						raw.toolsAdded === undefined
							? undefined
							: array(raw.toolsAdded).map((value) => {
									const tool = object(value);
									const sampling = toolSampling(tool.constrainedSampling);
									return {
										name: name(tool.name),
										description: text(tool.description, 65_536),
										parameters: toolArguments(tool.parameters),
										...(sampling === undefined ? {} : { constrainedSampling: sampling }),
									};
								});
					return {
						role: "system",
						content: typeof raw.content === "string" ? text(raw.content) : array(raw.content).map(textBlock),
						...(sections === undefined
							? {}
							: {
									sections: Object.fromEntries(
										Object.entries(sections).map(([key, value]) => {
											if (key === "__proto__" || key === "constructor" || key === "prototype")
												throw invalid();
											return [text(key, 1024), value === null ? null : text(value)];
										}),
									),
								}),
						...(toolsAdded === undefined ? {} : { toolsAdded }),
						...(raw.toolsRemoved === undefined
							? {}
							: { toolsRemoved: array(raw.toolsRemoved).map((item) => ({ name: name(object(item).name) })) }),
						timestamp,
					};
				}
				case "user":
					return {
						role: "user",
						content: typeof raw.content === "string" ? text(raw.content) : array(raw.content).map(inputBlock),
						timestamp,
					};
				case "toolResult":
					if (typeof raw.isError !== "boolean") throw invalid();
					return {
						role: "toolResult",
						toolCallId: name(raw.toolCallId),
						toolName: name(raw.toolName),
						content: array(raw.content).map(inputBlock),
						isError: raw.isError,
						timestamp,
					};
				case "assistant": {
					const stop = raw.stopReason;
					if (
						!(
							stop === "stop" ||
							stop === "length" ||
							stop === "toolUse" ||
							stop === "error" ||
							stop === "aborted" ||
							stop === "deferred" ||
							stop === "pending"
						)
					)
						throw invalid();
					return {
						role: "assistant",
						api: raw.api === "steward" ? "steward" : "foreign",
						provider: "steward",
						model: text(raw.model, 256),
						...(raw.api === "steward" && isContinuityRef(raw.responseId) ? { responseId: raw.responseId } : {}),
						content: array(raw.content).map(assistantBlock),
						stopReason: stop === "deferred" ? "error" : stop,
						usage: projectUsage(raw.usage),
						timestamp,
					};
				}
				default:
					throw invalid();
			}
		}),
	};
}

/** Count the tools actually available after applying the transcript's system deltas in order. */
export function transcriptToolCount({ messages }: StewardTranscript): number {
	const active = new Set<string>();
	for (const message of messages) {
		if (message?.role !== "system") continue;
		if (Array.isArray(message.toolsRemoved))
			for (const tool of message.toolsRemoved) if (typeof tool?.name === "string") active.delete(tool.name);
		if (Array.isArray(message.toolsAdded))
			for (const tool of message.toolsAdded) if (typeof tool?.name === "string") active.add(tool.name);
	}
	return active.size;
}
