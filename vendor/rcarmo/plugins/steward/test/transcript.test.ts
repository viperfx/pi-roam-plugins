import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-roam/v1/server";
import { MAX_CONTEXT_BYTES } from "../proxy.ts";
import { boundedTranscript, readStewardTranscript, transcriptToolCount } from "../transcript.ts";

const tool = (name: string) => ({ name, description: "Fixture tool", parameters: { type: "object" } });

test("preserves normalized system prompt and tool declarations, with active tools replayed in order", () => {
	const context = normalizeContext({
		systemPrompt: "Fixture instruction",
		tools: [tool("one"), tool("two")],
		messages: [
			{
				role: "system",
				content: "Fixture update",
				toolsRemoved: [{ name: "one" }],
				toolsAdded: [tool("two"), tool("three")],
				timestamp: 2,
			},
			{ role: "user", content: "Fixture request", timestamp: 3 },
			{ role: "system", content: "", toolsRemoved: [{ name: "three" }], timestamp: 4 },
		],
	});
	const wire = boundedTranscript(context);
	assert.deepEqual(Object.keys(wire), ["messages"]);
	assert.strictEqual(wire.messages, context.messages);
	const leading = wire.messages[0];
	assert.ok(leading?.role === "system");
	assert.equal(leading.content, "Fixture instruction");
	assert.deepEqual(leading.toolsAdded, [tool("one"), tool("two")]);
	assert.equal(transcriptToolCount(wire), 1);
	assert.deepEqual(readStewardTranscript(wire), wire);
});

test("public transcript rejects invalid roles and drops external identity and native controls", () => {
	assert.throws(
		() => readStewardTranscript({ messages: [{ role: "process", content: [], timestamp: 0 }] }),
		/invalid public transcript/,
	);
	const id = "00112233-0000-4000-8000-0123456789ab";
	const messages = [
		{
			role: "assistant",
			api: "some-external-api",
			provider: "private-provider-id",
			model: "fixture-chat",
			stopReason: "toolUse",
			responseId: id,
			responseModel: "private-model",
			timestamp: 1,
			content: [
				{ type: "thinking", thinking: "public", thinkingSignature: "private", redacted: true },
				{
					type: "toolCall",
					id: "local-pair",
					name: "example",
					arguments: { input: 1 },
					namespace: "private",
					thoughtSignature: "private",
				},
			],
		},
		{
			role: "toolResult",
			toolCallId: "local-pair",
			toolName: "example",
			content: [{ type: "text", text: "result" }],
			details: { private: true },
			isError: false,
			timestamp: 2,
		},
	];
	const projected = readStewardTranscript({ messages });
	assert.ok(!JSON.stringify(projected).includes("private"));
	assert.ok(!JSON.stringify(projected).includes(id));
	assert.equal(projected.messages[0]?.role, "assistant");
	const local = readStewardTranscript({ messages: [{ ...messages[0], api: "steward" }, messages[1]] });
	assert.equal(local.messages[0]?.role === "assistant" ? local.messages[0].responseId : undefined, id);
});

test("rejects an oversized UTF-8 transcript before worker transport", () => {
	const nearLimit = "é".repeat(MAX_CONTEXT_BYTES / 2);
	const context = normalizeContext({ messages: [{ role: "user", content: nearLimit, timestamp: 1 }] });
	assert.throws(() => boundedTranscript(context), /exceeds the size limit/);
});
