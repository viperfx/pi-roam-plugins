// The board HTTP client: request shapes (method, path, headers, body), token read fresh per call, profile header on
// writes, response parsing, and error on non-2xx — all against a mock fetch (no live board).

import assert from "node:assert/strict";
import { it } from "node:test";
import { BoardClient } from "../src/client.ts";

interface RecordedCall {
	readonly url: string;
	readonly method: string;
	readonly headers: Record<string, string>;
	readonly body: unknown;
}

/** A mock `fetch` that records each call and returns the queued JSON responses in order. */
function mockFetch(responses: { ok?: boolean; status?: number; json?: unknown; text?: string }[]) {
	const calls: RecordedCall[] = [];
	let i = 0;
	const impl = (async (url: string, init: RequestInit) => {
		calls.push({
			url,
			method: (init.method ?? "GET") as string,
			headers: init.headers as Record<string, string>,
			body: init.body ? JSON.parse(init.body as string) : undefined,
		});
		const r = responses[i++] ?? { ok: true, json: {} };
		return {
			ok: r.ok ?? true,
			status: r.status ?? 200,
			json: async () => r.json ?? {},
			text: async () => r.text ?? "",
		} as Response;
	}) as unknown as typeof fetch;
	return { impl, calls };
}

const BASE = "http://127.0.0.1:4100/api/board";

function makeClient(responses: Parameters<typeof mockFetch>[0], token = () => "tok-1") {
	const { impl, calls } = mockFetch(responses);
	return { client: new BoardClient({ base: BASE, token, fetchImpl: impl }), calls };
}

it("createTask POSTs /tasks with channel/text/labels, the owner bearer, and the profile header", async () => {
	const { client, calls } = makeClient([
		{
			json: {
				task: {
					id: "42",
					channel: "work",
					text: "do it",
					thread: "t1",
					labels: { bot: "grok" },
					createdAt: "2026-01-01",
					task: { state: "open", epoch: 0 },
				},
			},
		},
	]);
	const task = await client.createTask({
		channel: "work",
		text: "do it",
		labels: { bot: "grok", step: "research" },
		profile: "pi/sess-1",
	});
	assert.equal(calls[0]?.method, "POST");
	assert.equal(calls[0]?.url, `${BASE}/tasks`);
	assert.equal(calls[0]?.headers.authorization, "Bearer tok-1");
	assert.equal(calls[0]?.headers["x-board-profile"], "pi/sess-1");
	assert.deepEqual(calls[0]?.body, { channel: "work", text: "do it", labels: { bot: "grok", step: "research" } });
	assert.equal(task.id, "42");
	assert.equal(task.state, "open");
});

it("createTask includes needs when given and tolerates a bare message-with-task response", async () => {
	const { client, calls } = makeClient([
		{
			json: {
				id: "7",
				channel: "work",
				text: "x",
				thread: "t",
				labels: {},
				createdAt: "d",
				task: { state: "waiting", epoch: 0 },
			},
		},
	]);
	const task = await client.createTask({ channel: "work", text: "x", needs: ["3", "4"], profile: "pi" });
	assert.deepEqual((calls[0]?.body as { needs: string[] }).needs, ["3", "4"]);
	assert.equal(task.id, "7");
	assert.equal(task.state, "waiting");
});

it("listTasks GETs /tasks with channel + state + repeated label params, no profile header", async () => {
	const { client, calls } = makeClient([
		{
			json: {
				tasks: [
					{
						message: {
							id: "1",
							channel: "work",
							text: "a",
							thread: "t",
							labels: { bot: "grok" },
							createdAt: "d",
							task: { state: "open", epoch: 0 },
						},
					},
				],
			},
		},
	]);
	const tasks = await client.listTasks({ channel: "work", state: "all", labels: { bot: "grok" } });
	assert.equal(calls[0]?.method, "GET");
	assert.match(calls[0]?.url ?? "", /\/tasks\?/);
	assert.match(calls[0]?.url ?? "", /channel=work/);
	assert.match(calls[0]?.url ?? "", /state=all/);
	assert.match(calls[0]?.url ?? "", /label=bot%3Dgrok/);
	assert.equal(calls[0]?.headers["x-board-profile"], undefined);
	assert.equal(tasks[0]?.id, "1");
});

it("getTask GETs /messages/:id and maps the task + replies", async () => {
	const { client, calls } = makeClient([
		{
			json: {
				message: {
					id: "5",
					channel: "work",
					text: "q",
					thread: "t",
					labels: {},
					createdAt: "d",
					by: { actor: "local:user:viperfx+pi/sess-1" },
					task: { state: "completed", result: "done", reason: null, epoch: 1 },
				},
				replies: [{ id: "6", text: "answer", by: { actor: "local:user:viperfx+grok" }, createdAt: "d2" }],
			},
		},
	]);
	const detail = await client.getTask("5");
	assert.equal(calls[0]?.url, `${BASE}/messages/5`);
	assert.equal(detail.state, "completed");
	assert.equal(detail.result, "done");
	assert.equal(detail.replies[0]?.text, "answer");
	assert.equal(detail.replies[0]?.author, "local:user:viperfx+grok");
	assert.equal(detail.creator, "local:user:viperfx+pi/sess-1");
});

it("claimTask POSTs /tasks/:id/claim and returns the claim fence", async () => {
	const { client, calls } = makeClient([
		{ json: { claim: { epoch: 2, token: "ct", until: "2026-01-01T00:00:00Z" } } },
	]);
	const claim = await client.claimTask("5", { profile: "pi/sess-1" });
	assert.equal(calls[0]?.method, "POST");
	assert.equal(calls[0]?.url, `${BASE}/tasks/5/claim`);
	assert.equal(claim.epoch, 2);
	assert.equal(claim.token, "ct");
});

it("completeTask / failTask POST the fenced body with epoch+token", async () => {
	const { client, calls } = makeClient([{ json: {} }, { json: {} }]);
	await client.completeTask("5", { epoch: 2, token: "ct", result: "ok", profile: "pi" });
	await client.failTask("5", { epoch: 2, token: "ct", reason: "nope", profile: "pi" });
	assert.equal(calls[0]?.url, `${BASE}/tasks/5/complete`);
	assert.deepEqual(calls[0]?.body, { epoch: 2, token: "ct", result: "ok" });
	assert.equal(calls[1]?.url, `${BASE}/tasks/5/fail`);
	assert.deepEqual(calls[1]?.body, { epoch: 2, token: "ct", reason: "nope" });
});

it("replyToTask POSTs /messages { re, text } with the profile header and returns the new reply id", async () => {
	const { client, calls } = makeClient([{ json: { message: { id: "99" } } }]);
	const res = await client.replyToTask("42", { text: "any update?", profile: "pi/sess-1" });
	assert.equal(calls[0]?.method, "POST");
	assert.equal(calls[0]?.url, `${BASE}/messages`);
	assert.equal(calls[0]?.headers["x-board-profile"], "pi/sess-1");
	assert.deepEqual(calls[0]?.body, { re: "42", text: "any update?" });
	assert.equal(res.id, "99");
});

it("replyToTask tolerates a board that omits the reply id", async () => {
	const { client } = makeClient([{ json: {} }]);
	const res = await client.replyToTask("42", { text: "hi", profile: "pi" });
	assert.equal(res.id, "");
});

it("inboxEvents GETs the doorbell with wait and after", async () => {
	const { client, calls } = makeClient([{ json: { events: [], cursor: "9" } }]);
	const page = await client.inboxEvents({ after: "8", waitSeconds: 25 });
	assert.match(calls[0]?.url ?? "", /\/me\/inbox\/events\?/);
	assert.match(calls[0]?.url ?? "", /wait=25/);
	assert.match(calls[0]?.url ?? "", /after=8/);
	assert.equal(page.cursor, "9");
});

it("reads the token fresh on every call (so a rotated token is picked up)", async () => {
	let n = 0;
	const { client, calls } = makeClient([{ json: { tasks: [] } }, { json: { tasks: [] } }], () => `tok-${++n}`);
	await client.listTasks({ channel: "work" });
	await client.listTasks({ channel: "work" });
	assert.equal(calls[0]?.headers.authorization, "Bearer tok-1");
	assert.equal(calls[1]?.headers.authorization, "Bearer tok-2");
});

it("throws with the status and body on a non-2xx response", async () => {
	const { client } = makeClient([{ ok: false, status: 401, text: "unauthorized" }]);
	await assert.rejects(() => client.listTasks({ channel: "work" }), /401 unauthorized/);
});
