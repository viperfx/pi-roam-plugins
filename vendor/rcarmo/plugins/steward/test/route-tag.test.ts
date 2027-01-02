import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, obj } from "@earendil-works/pi-roam/v1";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	createModels,
	createProvider,
	createRegistry,
	defineExtension,
	defineTool,
	GenerationTask,
	Harness,
	hook,
	MemoryStorage,
	type Model,
	type Report,
	type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { attributedStewardAnswer } from "../attribution.ts";
import { messages } from "../messages.ts";
import { lastRoutedBackend } from "../route-hint.ts";
import { RouteTag } from "../route-tag.ts";
import { recordRouteTag } from "../route-tag.worker.ts";

const PROVIDER = "steward-fixture";
const BACKEND = "fixture/actual-backend";
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function stream(model: Model<Api>, input: TranscriptContext) {
	const events = createAssistantMessageEventStream();
	const user = input.messages.findLast((message) => message.role === "user");
	const prompt =
		typeof user?.content === "string" ? user.content : user?.content[0]?.type === "text" ? user.content[0].text : "";
	const toolRound = prompt === "tool" && !input.messages.some((message) => message.role === "toolResult");
	const stopReason = prompt === "error" || prompt === "aborted" ? prompt : toolRound ? "toolUse" : "stop";
	const answer: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: toolRound
			? [{ type: "toolCall", id: "fixture_ping", name: "ping", arguments: {} }]
			: [{ type: "text", text: "Fixture answer" }],
		stopReason,
		timestamp: 1,
		usage: { ...COST, input: 5, output: 2, totalTokens: 7, cost: { ...COST, total: 0 } },
	};
	const message =
		model.id === "direct" ? { ...answer, responseModel: BACKEND } : attributedStewardAnswer(answer, BACKEND);
	if (stopReason === "aborted" || stopReason === "error")
		events.push({ type: "error", reason: stopReason, error: message });
	else events.push({ type: "done", reason: stopReason, message });
	events.end();
	return events;
}

test("routed answers get one data-only tag in their own conversation", { timeout: 5000 }, async (t) => {
	const models = createModels();
	models.setProvider(
		createProvider({
			id: PROVIDER,
			auth: { apiKey: { name: PROVIDER, resolve: async () => ({ auth: {} }) } },
			models: ["auto", "direct"].map(
				(id): Model<Api> => ({
					id,
					name: id,
					api: "steward",
					provider: PROVIDER,
					baseUrl: "",
					input: ["text"],
					cost: COST,
					contextWindow: 16_384,
					maxTokens: 1024,
					reasoning: false,
				}),
			),
			api: { stream, streamSimple: stream },
		}),
	);
	const registry = createRegistry();
	let delivered = Promise.withResolvers<void>();
	let separate = false;
	registry.install(
		defineExtension({
			name: "fixture.route-tags",
			tools: [
				defineTool({
					name: "ping",
					description: "Fixture tool",
					parameters: obj({}),
					execute: async () => ({ output: [{ type: "text", text: "pong" }] }),
				}),
			],
			hooks: [
				hook(GenerationTask, {
					async onRunEnd(end, api, ctx) {
						try {
							if (separate) {
								const conversation = await harness.conversation(api.conversationId, ctx);
								await conversation?.submit({ type: "write", entry: { kind: "fixture.intervening" } }, ctx);
							}
							await Promise.all([
								recordRouteTag(harness, end, api, ctx),
								recordRouteTag(harness, end, api, ctx),
							]);
							delivered.resolve();
						} catch (error) {
							delivered.reject(error);
						}
					},
				}),
			],
		}),
	);
	const reports: Report[] = [];
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models, registry, onReport: (report) => reports.push(report) },
		context,
	);
	t.after(() => harness.close(context));
	for (const [modelId, prompt, expectedTags] of [
		["auto", "fixture", 1],
		["auto", "tool", 1],
		["auto", "queued", 1],
		["direct", "fixture", 0],
		["auto", "error", 0],
		["auto", "aborted", 0],
	] as const) {
		delivered = Promise.withResolvers<void>();
		separate = prompt === "queued";
		const conversation = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { model: { provider: PROVIDER, modelId } },
			},
			context,
		);
		const before = await harness.usage(context);
		const input = await conversation.submit({ type: "input", content: prompt }, context);
		const [settled] = await Promise.all([input.wait(context), delivered.promise]);
		const transcript = await conversation.context(context);
		const tags = transcript.entries.filter(RouteTag.is);
		assert.equal(tags.length, expectedTags);
		const view = await conversation.watch(context);
		try {
			const id = String(conversation.id);
			assert.equal(lastRoutedBackend(view.value, id), expectedTags ? BACKEND : undefined);
			assert.equal(lastRoutedBackend(view.value, "wrong"), undefined);
			assert.equal(messages.in(undefined)("lastRouted", BACKEND), `(${BACKEND})`);
		} finally {
			await view.stop();
		}
		if (prompt === "error" || prompt === "aborted") {
			assert.equal(settled.status, "unanswered");
			continue;
		}
		assert.ok(settled.status === "done");
		for (const tag of tags) {
			assert.equal(tag.conversationId, conversation.id);
			assert.equal(tag.model, undefined);
			assert.deepEqual(tag.data, { answer: settled.answer, backend: BACKEND, separated: separate });
		}
		const after = await harness.usage(context);
		const key = `${PROVIDER}/${modelId === "direct" ? modelId : BACKEND}`;
		assert.equal(after.models[key]?.totalTokens - (before.models[key]?.totalTokens ?? 0), prompt === "tool" ? 14 : 7);
		assert.equal(after.models[`${PROVIDER}/auto`], undefined);
		const roles = transcript.messages.map((message) => message.role).filter((role) => role !== "system");
		assert.deepEqual(
			roles,
			prompt === "tool" ? ["user", "assistant", "toolResult", "assistant"] : ["user", "assistant"],
		);
	}
	assert.equal(reports.length, 0);
});
