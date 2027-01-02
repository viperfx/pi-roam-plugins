import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { convertMessages as googleMessages } from "@earendil-works/pi-ai/api/google-shared";
import { convertResponsesMessages as responsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import type { AssistantMessage, Model } from "@earendil-works/pi-roam/v1/worker";
import { publicProviderTranscript, StewardContinuity } from "../continuity.ts";
import { StewardStreamProjection } from "../projection.ts";
import { readStewardTranscript } from "../transcript.ts";
import { emptyUsage, isContinuityRef, StewardWorkerStream } from "../wire.ts";

const collision = "fixture-private-literal";
const code = "return await tools.pi__providers__model_provider__models({});";
const tool = {
	name: "codemode",
	description: "Fixture",
	parameters: { type: "object", properties: { code: { type: "string" } } },
};
const apis = [
	"openai-codex-responses",
	"openai-responses",
	"azure-openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-vertex",
	"openai-completions",
	"mistral-conversations",
	"pi-messages",
	"bedrock-converse-stream",
] as const;

for (const api of apis) {
	test(`${api}: private native ID collision does not block or alter a portable tool round`, async () => {
		const provider = "fixture-provider";
		const model = api.startsWith("google-") ? "gemini-3-fixture" : "fixture-model";
		const scope = {
			session: "session",
			steward: "fixture",
			revision: 1,
			upstream: "provider",
			requestedModel: model,
			binding: "fixture-binding",
			api,
			provider,
			model,
		};
		const cache = new StewardContinuity();
		const projection = new StewardStreamProjection({
			secrets: [collision],
			capture: (guard) => cache.capture(scope, guard),
		});
		const raw = {
			type: "toolCall",
			id: `native_${collision}|fc_private`,
			name: tool.name,
			arguments: { code },
		} as const;
		const events = [
			...projection.accept({ type: "start" }),
			...projection.accept({ type: "toolcall_start", contentIndex: 0 }),
			...projection.accept({
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: raw,
			}),
			...projection.accept({
				type: "done",
				reason: "toolUse",
				message: {
					api,
					model,
					content: [raw, { type: "thinking", thinking: "", thinkingSignature: collision }],
					usage: emptyUsage(),
				},
			}),
		];
		const answers: AssistantMessage[] = [];
		const reader = new StewardWorkerStream({ api: "steward", provider: "steward", model }, (event) => {
			if (event.type === "done") answers.push(event.message);
		});
		assert.ok(!JSON.stringify(events).includes(collision));
		for (const event of events) reader.accept(JSON.parse(JSON.stringify(event)));
		const answer = answers[0];
		assert.ok(answer && answers.length === 1);
		const call = answer.content[0];
		assert.ok(call?.type === "toolCall" && isContinuityRef(call.id));
		assert.deepEqual(call.arguments, { code });
		const context = readStewardTranscript(
			normalizeContext({
				tools: [tool],
				messages: [
					{ role: "user", content: "Check the fixture.", timestamp: 1 },
					answer,
					{
						role: "toolResult",
						toolName: tool.name,
						toolCallId: call.id,
						content: [{ type: "text", text: "result-7" }],
						isError: false,
						timestamp: 2,
					},
				],
			}),
		);
		assert.equal(cache.lookup(scope, model, context, true)?.api, api);
		const replay = normalizeContext(publicProviderTranscript(context));
		assert.ok(!JSON.stringify(replay).includes(collision));
		const target = {
			provider,
			id: model,
			name: model,
			contextWindow: 16384,
			maxTokens: 512,
			input: ["text"],
			reasoning: true,
			baseUrl: "https://steward-rounds.invalid",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} satisfies Omit<Model<typeof api>, "api">;
		if (api === "google-generative-ai" || api === "google-vertex") {
			const parts = googleMessages({ ...target, api }, replay).flatMap((row) => row.parts ?? []);
			assert.ok(parts.some((p) => p.functionCall?.id === call.id && p.functionCall.args?.code === code));
			assert.ok(parts.some((p) => p.functionResponse?.id === call.id));
		} else if (api === "anthropic-messages") {
			const bodies: string[] = [];
			await streamAnthropic({ ...target, api }, replay, {
				apiKey: "synthetic-key",
				maxRetries: 0,
				fetch: async (input, init) => {
					const request = new Request(input, init);
					assert.equal(new URL(request.url).hostname, "steward-rounds.invalid");
					bodies.push(await request.text());
					return Response.json(
						{
							type: "error",
							error: { type: "invalid_request_error", message: "Captured." },
						},
						{ status: 400 },
					);
				},
			}).result();
			assert.equal(bodies.length, 1);
			const body = bodies[0]!;
			assert.ok(body.includes(`"type":"tool_use","id":"${call.id}"`));
			assert.ok(body.includes(`"type":"tool_result","tool_use_id":"${call.id}"`));
			assert.ok(body.includes(code) && body.includes("result-7") && !body.includes(collision));
		} else if (api.endsWith("-responses")) {
			const rows = responsesMessages({ ...target, api }, replay, new Set([provider]), {
				grammarToolInputProperties: new Map([[tool.name, "code"]]),
			});
			assert.ok(
				rows.some((row) => row.type === "custom_tool_call" && row.call_id === call.id && row.input === code),
			);
			assert.ok(rows.some((row) => row.type === "custom_tool_call_output" && row.call_id === call.id));
		}
	});
}
