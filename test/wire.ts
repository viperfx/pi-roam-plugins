// What providers are sent for a conversation, by pi-ai's own code for each API, and how much of it their prompt caches
// have from the request before. Nothing leaves this process: a request stops once its body is built.
import assert from "node:assert/strict";
import {
	type Api,
	anthropicMessagesApi,
	type Message,
	type Model,
	openAICompletionsApi,
	openAIResponsesApi,
} from "@earendil-works/pi-roam/v1/worker";

const APIS = {
	"anthropic-messages": anthropicMessagesApi,
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
} as const;

/** A kind of model: its API, and whether it takes a changed prompt section where it changed. */
export type Wire = { readonly api: keyof typeof APIS; readonly inPlace: boolean };

/** Every way Pi sends a conversation that this plugin's changes can meet. */
export const WIRES: readonly Wire[] = (
	["anthropic-messages", "openai-completions", "openai-responses"] as const
).flatMap((api) => [
	{ api, inPlace: false },
	{ api, inPlace: true },
]);

/** The request's parts in the order providers cache them: the tools, the system prompt, the messages. */
export async function partsOf({ api, inPlace }: Wire, messages: readonly Message[]): Promise<readonly string[]> {
	const model = {
		id: "some-model",
		name: "Some model",
		api,
		provider: "compatible",
		baseUrl: "http://127.0.0.1:9",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: 1_000_000,
		maxTokens: 1_000,
		...(inPlace ? { compat: { supportsMidConvoSystemMessages: true } } : {}),
	} as unknown as Model<Api>;
	let body: Record<string, unknown> | undefined;
	const stream = APIS[api]().streamSimple(model as never, { messages: [...messages] } as never, {
		apiKey: "none",
		onPayload: (payload: unknown) => {
			body = payload as Record<string, unknown>;
			throw new Error("Not sent");
		},
	});
	await stream.result();
	assert.ok(body, `${api} built no request`);
	const list = (value: unknown) => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
	// Where a request asks for caching is no part of what is cached.
	const text = (part: unknown) =>
		JSON.stringify(part, (key, value) =>
			key === "cache_control" || key === "prompt_cache_breakpoint" ? undefined : value,
		);
	return [body.tools, body.instructions, body.system, body.messages, body.input].flatMap(list).map(text);
}

/** How many characters of `now` a provider has read before, and how many are new to it. */
export function cached(
	before: readonly string[],
	now: readonly string[],
): { readonly old: number; readonly fresh: number } {
	const same = now.findIndex((part, index) => part !== before[index]);
	const kept = same === -1 ? now.length : same;
	const size = (parts: readonly string[]) => parts.reduce((sum, part) => sum + part.length, 0);
	return { old: size(now.slice(0, kept)), fresh: size(now.slice(kept)) };
}
