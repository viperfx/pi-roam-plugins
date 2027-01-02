import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-roam/v1/worker";
import { replayStewardHistory, storedStewardBackend } from "../attribution.ts";
import { emptyUsage, StewardWorkerStream } from "../wire.ts";

const backend = "fixture-approved";
const provider = "fixture-provider";
const usage = { ...emptyUsage(), input: 10, output: 2, totalTokens: 12 };
function reply(model: string) {
	const answers: AssistantMessage[] = [];
	const reader = new StewardWorkerStream({ api: "steward", provider, model }, (event) => {
		if ("partial" in event) {
			assert.equal(event.partial.model, model);
			assert.equal(event.partial.responseModel, model === "auto" ? backend : undefined);
			assert.equal(event.partial.diagnostics, undefined);
		}
		if (event.type === "done") answers.push(event.message);
	});
	reader.accept({ type: "start", routedTo: backend });
	reader.accept({ type: "block", block: { kind: "text", text: "OK" } });
	reader.accept({ type: "done", reason: "stop", usage });
	assert.equal(answers.length, 1);
	return answers[0]!;
}

test("Auto attributes the completed reply, not the next request, to the selected backend", () => {
	const answer = reply("auto");
	assert.equal(answer.model, backend);
	assert.equal(answer.responseModel, backend);
	assert.equal(answer.api, "steward");
	assert.equal(answer.provider, provider);
	assert.deepEqual(answer.usage, usage);
	assert.deepEqual(answer.content, [{ type: "text", text: "OK" }]);
	assert.deepEqual(answer.diagnostics, [
		{
			type: "rcarmo.steward.router-attribution",
			timestamp: answer.timestamp,
			details: { requestedModel: "auto" },
		},
	]);
	assert.equal(storedStewardBackend(answer), backend);
	const replay = replayStewardHistory(normalizeContext({ messages: [answer] }));
	assert.equal(replay.messages[0]?.role === "assistant" && replay.messages[0].model, "auto");
	assert.equal(answer.model, backend);
});
test("never label direct, unmarked or inconsistent replies", () => {
	const direct = reply("direct");
	assert.equal(direct.model, "direct");
	assert.equal(direct.responseModel, undefined);
	const answer = reply("auto");
	for (const other of [
		direct,
		{ ...answer, diagnostics: undefined },
		{ ...answer, model: "other" },
		{ ...answer, api: "openai-responses" },
	])
		assert.equal(storedStewardBackend(other), undefined);
});
