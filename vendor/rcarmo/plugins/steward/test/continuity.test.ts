import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BedrockRuntimeClient,
	ConverseStreamCommand,
	type ConverseStreamCommandInput,
	type ConverseStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamBedrock } from "@earendil-works/pi-ai/api/bedrock-converse-stream";
import { convertMessages as googleMessages } from "@earendil-works/pi-ai/api/google-shared";
import { streamSimple as streamMistral } from "@earendil-works/pi-ai/api/mistral-conversations";
import { convertResponsesMessages as responsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { streamSimple as streamPiMessages } from "@earendil-works/pi-ai/api/pi-messages";
import { isRetryableAssistantError, retryAssistantCall } from "@earendil-works/pi-ai/utils/retry";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	ToolResultMessage,
} from "@earendil-works/pi-roam/v1/worker";
import {
	type ContinuityScope,
	publicProviderTranscript,
	publicRouteBinding,
	StewardContinuity,
	StewardRetry,
} from "../continuity.ts";
import { StewardStreamProjection } from "../projection.ts";
import {
	emptyUsage,
	invalidWireError,
	isContinuityRef,
	retryWireError,
	type StewardWireEvent,
	StewardWorkerStream,
	stewardWireError,
} from "../wire.ts";

const KEY = "dummy-credential-steward-9842";
const RAW_CALL = "fixture-provider-native-call";
const PRIVATE = "fixture-provider-opaque-handle";
const SCOPE = {
	session: "host-authenticated-session",
	steward: "steward-thing",
	revision: 3,
	upstream: "provider-thing",
	binding: "fixture-binding",
	requestedModel: "auto",
	api: "openai-responses",
	provider: "openai",
	model: "fixture-model",
} satisfies ContinuityScope;
const text = (value: string, textSignature?: string) => ({ type: "text" as const, text: value, textSignature });
const tool = (id = RAW_CALL, thoughtSignature?: string, namespace?: string) => ({
	type: "toolCall" as const,
	name: "fixture_tool",
	id,
	arguments: { test: true },
	thoughtSignature,
	namespace,
});

function project(cache: StewardContinuity, scope: ContinuityScope, content: AssistantMessage["content"] = [tool()]) {
	const projector = new StewardStreamProjection({
		secrets: [KEY],
		capture: (guard) => cache.capture(scope, guard),
	});
	const wire = [
		...projector.accept({ type: "start" }),
		...projector.accept({
			type: "done",
			reason: content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop",
			message: {
				content,
				api: scope.api,
				model: scope.model,
				responseId: PRIVATE,
				responseModel: PRIVATE,
				diagnostics: [{ message: KEY }],
			},
		}),
	];
	let answer: AssistantMessage | undefined;
	const reader = new StewardWorkerStream(
		{ api: "steward", provider: scope.provider, model: scope.requestedModel },
		(event) => {
			if (event.type === "done") answer = event.message;
		},
	);
	for (const event of wire) reader.accept(JSON.parse(JSON.stringify(event)));
	assert.ok(answer);
	assert.doesNotMatch(JSON.stringify(wire), /fixture-provider-opaque|fixture-provider-native|dummy-credential/);
	return answer;
}

/** Use actual adapter events without exposing their mutable partials to the worker. */
async function projectNative(
	cache: StewardContinuity,
	scope: ContinuityScope,
	events: AsyncIterable<AssistantMessageEvent>,
) {
	const projector = new StewardStreamProjection({
		secrets: [KEY],
		capture: (guard) => cache.capture(scope, guard),
	});
	let answer: AssistantMessage | undefined;
	const reader = new StewardWorkerStream(
		{ api: "steward", provider: scope.provider, model: scope.requestedModel },
		(event) => {
			if (event.type === "done") answer = event.message;
		},
	);
	for await (const event of events) {
		for (const safe of projector.accept(event)) {
			const wire = JSON.stringify(safe);
			assert.doesNotMatch(wire, /fixture-provider-opaque|fixture-provider-native|dummy-credential/);
			reader.accept(JSON.parse(wire));
		}
	}
	assert.ok(answer);
	return answer;
}

function fixtureContext(answer: AssistantMessage, more?: ToolResultMessage) {
	const call = answer.content.find((block) => block.type === "toolCall");
	const results: ToolResultMessage[] = call
		? [
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: "Fixture result." }],
					isError: false,
					timestamp: 2,
				},
			]
		: [];
	if (more) results.push(more);
	return normalizeContext({
		tools: [{ name: "fixture_tool", description: "Fixture", parameters: { type: "object", properties: {} } }],
		messages: [{ role: "user", content: "Check the fixture.", timestamp: 1 }, answer, ...results],
	});
}

function model<T extends ContinuityScope["api"]>(api: T, provider: string, id: string): Model<T> {
	return {
		api,
		id,
		provider,
		name: id,
		baseUrl: "https://steward-continuity.invalid",
		input: ["text"],
		reasoning: true,
		contextWindow: 16_384,
		maxTokens: 512,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

test("Responses adapter uses a local call/result pair and never replays response, text or tool item IDs", () => {
	const cache = new StewardContinuity();
	const answer = project(cache, SCOPE, [
		text("I'll check.", JSON.stringify({ v: 1, id: PRIVATE, phase: "commentary" })),
		tool(`${RAW_CALL}|fc_fixture_native`),
	]);
	const call = answer.content[1];
	assert.ok(call?.type === "toolCall" && isContinuityRef(call.id));
	assert.ok(isContinuityRef(answer.responseId));
	const context = fixtureContext(answer);
	const pin = cache.lookup(SCOPE, "auto", context, true);
	assert.equal(pin?.model, SCOPE.model);
	assert.equal(
		cache.lookup(
			SCOPE,
			"auto",
			{ messages: [...context.messages, { role: "user", content: "New turn", timestamp: 3 }] },
			true,
		),
		undefined,
	);
	const rows = responsesMessages(
		model(SCOPE.api, SCOPE.provider, SCOPE.model),
		publicProviderTranscript(context),
		new Set([SCOPE.provider]),
	);
	assert.ok(rows.some((item) => item.type === "function_call" && item.id === undefined && item.call_id === call.id));
	assert.ok(rows.some((item) => item.type === "function_call_output" && item.call_id === call.id));
	assert.doesNotMatch(JSON.stringify(rows), /fc_fixture_native|fixture-provider-opaque|fixture-provider-native/);
});

test("Google and Anthropic adapters serialize normalized local tool pairs", async (t) => {
	const cache = new StewardContinuity();
	const google = { ...SCOPE, api: "google-generative-ai", provider: "google", model: "gemini-3-fixture" } as const;
	const answer = project(cache, google);
	const googleCall = answer.content[0];
	assert.ok(googleCall?.type === "toolCall" && isContinuityRef(googleCall.id));
	const rows = googleMessages(
		model(google.api, google.provider, google.model),
		publicProviderTranscript(fixtureContext(answer)),
	);
	assert.ok(rows.some(({ parts }) => parts?.some((part) => part.functionCall?.id === googleCall.id)));
	assert.ok(rows.some(({ parts }) => parts?.some((part) => part.functionResponse?.id === googleCall.id)));
	const anthropic = { ...SCOPE, api: "anthropic-messages", provider: "anthropic", model: "claude-fixture" } as const;
	const assistant = project(cache, anthropic);
	const anthropicCall = assistant.content[0];
	assert.ok(anthropicCall?.type === "toolCall" && isContinuityRef(anthropicCall.id));
	const requests: unknown[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | Request | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		assert.equal(new URL(request.url).hostname, "steward-continuity.invalid");
		requests.push(await request.json());
		return Response.json(
			{ type: "error", error: { type: "invalid_request_error", message: "Fixture captured." } },
			{ status: 400 },
		);
	});
	await streamAnthropic(
		model(anthropic.api, anthropic.provider, anthropic.model),
		publicProviderTranscript(fixtureContext(assistant)),
		{ apiKey: KEY, maxRetries: 0 },
	).result();
	assert.equal(requests.length, 1);
	const native = JSON.stringify(requests[0]);
	assert.ok(native.includes(`"type":"tool_use","id":"${anthropicCall.id}"`));
	assert.ok(native.includes(`"type":"tool_result","tool_use_id":"${anthropicCall.id}"`));
	assert.doesNotMatch(native, /fixture-provider-opaque|fixture-provider-native/);
});

test("signed Responses replies replay only a public local tool pair", () => {
	for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses"]) {
		const cache = new StewardContinuity();
		const scope = { ...SCOPE, api };
		const answer = project(cache, scope, [
			{ type: "thinking", thinking: "Public summary.", thinkingSignature: PRIVATE },
			tool(`${RAW_CALL}-${KEY}|fc_fixture_native`),
		]);
		assert.deepEqual(answer.content[0], { type: "thinking", thinking: "Public summary." });
		const call = answer.content[1];
		assert.ok(call?.type === "toolCall" && isContinuityRef(call.id));
		const context = fixtureContext(answer);
		const pin = cache.lookup(scope, scope.requestedModel, context, true);
		assert.equal(pin?.model, scope.model);
		const rows = responsesMessages(
			model(api, scope.provider, scope.model),
			publicProviderTranscript(context),
			new Set([scope.provider]),
		);
		assert.equal(
			rows.some((item) => item.type === "reasoning"),
			false,
		);
		assert.ok(
			rows.some((item) => item.type === "function_call" && item.id === undefined && item.call_id === call.id),
		);
		assert.ok(rows.some((item) => item.type === "function_call_output" && item.call_id === call.id));
		assert.doesNotMatch(JSON.stringify(rows), /fc_fixture_native|fixture-provider-opaque|dummy-credential/);
	}
});

test("deterministic Steward failures do not consume the assistant retry budget", async () => {
	const identity = { api: "steward", provider: "steward", model: "auto" };
	const result = (failure: StewardWireEvent): AssistantMessage => {
		let output: AssistantMessage | undefined;
		const reader = new StewardWorkerStream(identity, (event) => {
			if (event.type === "error") output = event.error;
		});
		assert.equal(reader.accept(JSON.parse(JSON.stringify(failure))), true);
		assert.ok(output);
		return output;
	};
	const policy = { enabled: true, maxRetries: 3, baseDelayMs: 1 };
	for (const failure of [invalidWireError(), retryWireError(), stewardWireError(true)]) {
		const first = result(failure);
		assert.equal(isRetryableAssistantError(first), false);
		let calls = 0;
		const final = await retryAssistantCall(
			async () => {
				calls++;
				return first;
			},
			policy,
			undefined,
		);
		assert.equal(calls, 1);
		assert.equal(final, first);
	}
	const transient = result(stewardWireError(false));
	assert.equal(isRetryableAssistantError(transient), true);
	let calls = 0;
	await retryAssistantCall(
		async () => {
			calls++;
			return transient;
		},
		policy,
		undefined,
	);
	assert.equal(calls, 4);
});

test("signed and extended tool calls keep their portable pair without retaining native state", () => {
	const cache = new StewardContinuity();
	for (const [scope, content] of [
		[SCOPE, [{ type: "thinking", thinking: "", redacted: true, thinkingSignature: PRIVATE }, tool()]],
		[SCOPE, [tool(RAW_CALL, PRIVATE)]],
		[
			{ ...SCOPE, api: "anthropic-messages" },
			[{ type: "thinking", thinking: "A summary.", thinkingSignature: PRIVATE }, tool()],
		],
		[{ ...SCOPE, api: "anthropic-messages" }, [{ type: "thinking", thinking: "", redacted: true }, tool()]],
		[
			{ ...SCOPE, api: "bedrock-converse-stream" },
			[{ type: "thinking", thinking: "", redacted: true, thinkingSignature: PRIVATE }, tool()],
		],
		[{ ...SCOPE, api: "google-generative-ai" }, [tool(RAW_CALL, PRIVATE)]],
		[{ ...SCOPE, api: "pi-messages" }, [tool(RAW_CALL, PRIVATE)]],
		[{ ...SCOPE, api: "pi-messages" }, [text("Signed text.", PRIVATE), tool()]],
		[
			{ ...SCOPE, api: "mistral-conversations" },
			[{ type: "thinking", thinking: "A summary.", thinkingSignature: PRIVATE }, tool()],
		],
		[SCOPE, [tool(RAW_CALL, undefined, PRIVATE)]],
		[{ ...SCOPE, api: "custom-adapter" }, [tool()]],
	] satisfies [ContinuityScope, AssistantMessage["content"]][]) {
		const answer = project(cache, scope, content);
		const transcript = fixtureContext(answer);
		assert.equal(cache.lookup(SCOPE, "auto", transcript, true)?.api, scope.api);
		assert.doesNotMatch(
			JSON.stringify(publicProviderTranscript(transcript)),
			/fixture-provider-opaque|dummy-credential/,
		);
	}
	const vendorTool = { ...tool(), providerContinuation: PRIVATE };
	assert.ok(project(cache, { ...SCOPE, api: "pi-messages" }, [vendorTool]).responseId);
	assert.throws(() => project(cache, { ...SCOPE, binding: undefined }), StewardRetry);
	const answer = project(cache, { ...SCOPE, binding: undefined }, [text("Safe completion.", PRIVATE)]);
	assert.equal(answer.responseId, undefined);
	let error = "";
	const reader = new StewardWorkerStream({ api: "steward", provider: "steward", model: "auto" }, (event) => {
		if (event.type === "error") error = event.error.errorMessage ?? "";
	});
	assert.equal(reader.accept(retryWireError()), true);
	assert.match(error, /Start a new turn and retry/);
	assert.doesNotMatch(error, /fixture-provider/);
});

test("a pin requires an intact active round and the same authorized native route definition", () => {
	const cache = new StewardContinuity();
	const definitionA = { endpoint: "fixture", configRevision: "synthetic-A" };
	const definitionB = { endpoint: "fixture", configRevision: "synthetic-B" };
	const routeA = publicRouteBinding(definitionA);
	const routeB = publicRouteBinding(definitionB);
	assert.ok(routeA && routeB && routeA !== routeB);
	assert.equal(publicRouteBinding(undefined), undefined);
	assert.equal(routeA, publicRouteBinding(definitionA));
	const scope = { ...SCOPE, binding: routeA };
	const answer = project(cache, scope);
	const context = fixtureContext(answer);
	const pin = cache.lookup(scope, "auto", context, true);
	assert.ok(pin);
	cache.assertBinding(pin, scope);
	for (const change of [{ session: "other" }, { steward: "other" }, { revision: 4 }, { upstream: "other" }]) {
		assert.throws(() => cache.lookup({ ...scope, ...change }, "auto", context, true), StewardRetry);
	}
	for (const change of [
		{ binding: routeB },
		{ binding: undefined },
		{ api: "other" },
		{ model: "other" },
		{ provider: "other" },
	]) {
		assert.throws(() => cache.assertBinding(pin, { ...scope, ...change }), StewardRetry);
	}
	assert.throws(() => cache.lookup(scope, "other", context, true), StewardRetry);
	assert.throws(
		() => cache.lookup(scope, "auto", fixtureContext({ ...answer, responseId: undefined }), true),
		StewardRetry,
	);
	assert.throws(
		() =>
			cache.lookup(
				scope,
				"auto",
				fixtureContext({ ...answer, content: [text("different turn"), ...answer.content] }),
				true,
			),
		StewardRetry,
	);
	assert.throws(() => cache.lookup(scope, "auto", { messages: context.messages.slice(0, -1) }, true), StewardRetry);
});

test("worker-supplied opaque metadata is never forwarded, even when it claims the native API", () => {
	const answer = project(new StewardContinuity(), SCOPE);
	const fabricated = {
		...answer,
		api: SCOPE.api,
		provider: SCOPE.provider,
		model: SCOPE.model,
		responseId: PRIVATE,
		responseModel: PRIVATE,
		content: [text("Useful output.", PRIVATE), tool(RAW_CALL, PRIVATE, PRIVATE)],
	};
	const rows = publicProviderTranscript(fixtureContext(fabricated)).messages;
	assert.doesNotMatch(JSON.stringify(rows), /fixture-provider-opaque/);
	assert.equal(rows.find((item) => item.role === "assistant")?.api, "steward");
});

test("expires, evicts, and discards route pins", () => {
	let clock = 0;
	const cache = new StewardContinuity(() => clock);
	const retained = project(cache, SCOPE);
	assert.ok(cache.lookup(SCOPE, "auto", fixtureContext(retained), true));
	clock += 60 * 60 * 1000;
	assert.throws(() => cache.lookup(SCOPE, "auto", fixtureContext(retained), true), StewardRetry);
	const earliest = project(cache, SCOPE);
	for (let index = 0; index < 256; index++) project(cache, SCOPE, [tool(`opaque-${index}`)]);
	assert.throws(() => cache.lookup(SCOPE, "auto", fixtureContext(earliest), true), StewardRetry);
	const newest = project(cache, SCOPE);
	cache.discard(SCOPE.steward, SCOPE.session);
	assert.throws(() => cache.lookup(SCOPE, "auto", fixtureContext(newest), true), StewardRetry);
});

const sse = (...events: unknown[]) =>
	new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
const firstTurn = () => normalizeContext({ messages: [{ role: "user", content: "Check the fixture.", timestamp: 1 }] });

function portableMock(path: string, respond: (request: number) => Response) {
	const requests: unknown[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(request.url, `https://steward-continuity.invalid${path}`);
		assert.equal(request.method, "POST");
		assert.equal(request.headers.get("authorization"), `Bearer ${KEY}`);
		requests.push(await request.json());
		return respond(requests.length);
	};
	return { requests, fetch };
}

test("Radius pi-messages SDK sends a complete local tool pair and no native reply handle", async () => {
	const cache = new StewardContinuity();
	const scope = { ...SCOPE, api: "pi-messages", provider: "radius", model: "radius-fixture" } as const;
	const native = model(scope.api, scope.provider, scope.model);
	const mock = portableMock("/messages", (request) =>
		request === 1
			? sse(
					{ type: "start" },
					{ type: "toolcall_start", contentIndex: 0, id: RAW_CALL, toolName: "fixture_tool" },
					{ type: "toolcall_delta", contentIndex: 0, delta: '{"test":' },
					{ type: "toolcall_delta", contentIndex: 0, delta: "true}" },
					{ type: "toolcall_end", contentIndex: 0, toolCall: tool() },
					{ type: "done", reason: "toolUse", responseId: PRIVATE, responseModel: PRIVATE, usage: emptyUsage() },
				)
			: sse(
					{ type: "start" },
					{ type: "text_start", contentIndex: 0 },
					{ type: "text_end", contentIndex: 0, content: "Fixture answer." },
					{ type: "done", reason: "stop", usage: emptyUsage() },
				),
	);
	const options = { apiKey: KEY, fetch: mock.fetch };
	const answer = await projectNative(cache, scope, streamPiMessages(native, firstTurn(), options));
	const call = answer.content.find((block) => block.type === "toolCall");
	assert.ok(call && isContinuityRef(call.id));
	const context = fixtureContext(answer);
	const pin = cache.lookup(scope, "auto", context, true);
	assert.ok(pin);
	cache.assertBinding(pin, scope);
	const second = await streamPiMessages(native, publicProviderTranscript(context), options).result();
	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "Fixture answer.", textSignature: undefined }]);
	assert.equal(mock.requests.length, 2);
	const payload = mock.requests[1] as { model: string; context: ReturnType<typeof firstTurn>; options: object };
	assert.equal(payload.model, scope.model);
	assert.deepEqual(payload.context.messages.find((message) => message.role === "assistant")?.content, [
		{ type: "toolCall", id: call.id, name: "fixture_tool", arguments: { test: true } },
	]);
	assert.equal(payload.context.messages.find((message) => message.role === "toolResult")?.toolCallId, call.id);
	assert.doesNotMatch(
		JSON.stringify(payload),
		/fixture-provider-native|fixture-provider-opaque|responseId|sessionId|dummy-credential/,
	);
});

test("Mistral SDK normalizes the Steward alias to one matching nine-character call/result ID", async () => {
	const cache = new StewardContinuity();
	const scope = { ...SCOPE, api: "mistral-conversations", provider: "mistral", model: "mistral-fixture" } as const;
	const native = model(scope.api, scope.provider, scope.model);
	const rawMistralId = "McpT9a1z2";
	const chunk = (delta: object, finish_reason: string | null) => ({
		id: PRIVATE,
		object: "chat.completion.chunk",
		created: 1,
		model: scope.model,
		choices: [{ index: 0, delta, finish_reason }],
	});
	const mock = portableMock("/v1/chat/completions", (request) =>
		request === 1
			? sse(
					chunk(
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: rawMistralId,
									type: "function",
									function: { name: "fixture_tool", arguments: '{"test":true}' },
								},
							],
						},
						null,
					),
					chunk({}, "tool_calls"),
				)
			: sse(chunk({ role: "assistant", content: "Fixture answer." }, null), chunk({}, "stop")),
	);
	const options = { apiKey: KEY, fetch: mock.fetch };
	const answer = await projectNative(cache, scope, streamMistral(native, firstTurn(), options));
	const call = answer.content.find((block) => block.type === "toolCall");
	assert.ok(call && isContinuityRef(call.id));
	const context = fixtureContext(answer);
	const pin = cache.lookup(scope, "auto", context, true);
	assert.ok(pin);
	cache.assertBinding(pin, scope);
	const second = await streamMistral(native, publicProviderTranscript(context), options).result();
	assert.equal(second.stopReason, "stop");
	assert.deepEqual(second.content, [{ type: "text", text: "Fixture answer." }]);
	assert.equal(mock.requests.length, 2);
	const payload = mock.requests[1] as {
		messages: {
			role: string;
			tool_calls?: { id: string; function: { name: string; arguments: string } }[];
			tool_call_id?: string;
			content?: unknown;
		}[];
	};
	const assistant = payload.messages.find((message) => message.role === "assistant")?.tool_calls?.[0];
	assert.ok(assistant);
	assert.match(assistant.id, /^[A-Za-z0-9]{9}$/);
	assert.notEqual(assistant.id, rawMistralId);
	assert.notEqual(assistant.id, call.id);
	assert.deepEqual(assistant.function, { name: "fixture_tool", arguments: '{"test":true}' });
	const result = payload.messages.find((message) => message.role === "tool");
	assert.equal(result?.tool_call_id, assistant.id);
	assert.deepEqual(result?.content, [{ type: "text", text: "Fixture result." }]);
	assert.doesNotMatch(
		JSON.stringify(payload),
		/McpT9a1z2|fixture-provider-opaque|responseId|sessionId|dummy-credential/,
	);
});

test("Bedrock SDK builds a matching ConverseStream tool pair without the custom fetch observer", async (t) => {
	const cache = new StewardContinuity();
	const scope = {
		...SCOPE,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		model: "anthropic.claude-fixture-v1:0",
	} as const;
	const native = model(scope.api, scope.provider, scope.model);
	const commands: ConverseStreamCommandInput[] = [];
	// Intercept before the AWS SDK resolves its signer, region endpoint or HTTP handler.
	t.mock.method(BedrockRuntimeClient.prototype, "send", async (command: unknown) => {
		assert.ok(command instanceof ConverseStreamCommand);
		commands.push(command.input);
		const request = commands.length;
		async function* items(): AsyncGenerator<ConverseStreamOutput> {
			yield { messageStart: { role: "assistant" } };
			if (request === 1) {
				yield {
					contentBlockStart: {
						contentBlockIndex: 0,
						start: { toolUse: { toolUseId: RAW_CALL, name: "fixture_tool" } },
					},
				};
				yield { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"test":' } } } };
				yield { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: "true}" } } } };
				yield { contentBlockStop: { contentBlockIndex: 0 } };
				yield { messageStop: { stopReason: "tool_use" } };
			} else {
				yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Fixture answer." } } };
				yield { contentBlockStop: { contentBlockIndex: 0 } };
				yield { messageStop: { stopReason: "end_turn" } };
			}
		}
		return { $metadata: {}, stream: items() };
	});
	const options = { apiKey: KEY, env: { AWS_BEDROCK_SKIP_AUTH: "1", AWS_REGION: "us-east-1", NO_PROXY: "*" } };
	const unsupported = await streamBedrock(native, firstTurn(), {
		...options,
		fetch: async () => {
			throw new Error("This fixture never dispatches HTTP");
		},
	}).result();
	assert.equal(unsupported.stopReason, "error");
	assert.match(unsupported.errorMessage ?? "", /Custom fetch is not supported/);
	assert.equal(commands.length, 0);
	const first = await projectNative(cache, scope, streamBedrock(native, firstTurn(), options));
	const call = first.content.find((block) => block.type === "toolCall");
	assert.ok(call && isContinuityRef(call.id));
	const context = fixtureContext(first);
	const pin = cache.lookup(scope, "auto", context, true);
	assert.ok(pin);
	cache.assertBinding(pin, scope);
	const answer = await streamBedrock(native, publicProviderTranscript(context), options).result();
	assert.equal(answer.stopReason, "stop");
	assert.deepEqual(answer.content, [{ type: "text", text: "Fixture answer." }]);
	assert.equal(commands.length, 2);
	assert.deepEqual(commands[1]?.messages?.find(({ role }) => role === "assistant")?.content, [
		{ toolUse: { toolUseId: call.id, name: "fixture_tool", input: { test: true } } },
	]);
	assert.deepEqual(commands[1]?.messages?.at(-1)?.content, [
		{ toolResult: { toolUseId: call.id, content: [{ text: "Fixture result." }], status: "success" } },
	]);
	assert.doesNotMatch(
		JSON.stringify(commands),
		/responseId|fixture-provider-native|fixture-provider-opaque|dummy-credential/,
	);
});
