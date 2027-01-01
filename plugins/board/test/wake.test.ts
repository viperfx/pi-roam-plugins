// The bot-wake path: env-var prefix derivation, config-file parsing (prefixed + plain fallback, quotes/comments),
// path resolution + traversal guard, the wake POST shape, and the strict fail-open contract (missing file / non-2xx /
// thrown fetch all yield `false`, never a throw).

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	botEnvPrefix,
	buildWakeBody,
	parseBotConfig,
	postWake,
	readBotConfig,
	resolveBotConfigPath,
	wakeBot,
} from "../src/wake.ts";

interface RecordedCall {
	readonly url: string;
	readonly method: string;
	readonly headers: Record<string, string>;
	readonly body: unknown;
}

/** A mock `fetch` recording each call and returning queued responses; `throws` makes the call reject (transport error). */
function mockFetch(responses: { ok?: boolean; status?: number; throws?: boolean }[]) {
	const calls: RecordedCall[] = [];
	let i = 0;
	const impl = (async (url: string, init: RequestInit) => {
		calls.push({
			url,
			method: (init.method ?? "GET") as string,
			headers: init.headers as Record<string, string>,
			body: init.body ? JSON.parse(init.body as string) : undefined,
		});
		const r = responses[i++] ?? { ok: true };
		if (r.throws) throw new Error("network down");
		return { ok: r.ok ?? true, status: r.status ?? 200 } as Response;
	}) as unknown as typeof fetch;
	return { impl, calls };
}

it("derives the env-var prefix: upper-cased, non-alphanumerics folded to _", () => {
	assert.equal(botEnvPrefix("last30days"), "LAST30DAYS");
	assert.equal(botEnvPrefix("pi-roam-watch"), "PI_ROAM_WATCH");
	assert.equal(botEnvPrefix("Grok.Bot"), "GROK_BOT");
});

it("resolves the config path as <baseDir or default>/<bot>.env with ~ expanded", () => {
	assert.equal(
		resolveBotConfigPath({ bot: "last30days", home: "/home/v" }),
		"/home/v/.config/grok-bot/last30days.env",
	);
	assert.equal(
		resolveBotConfigPath({ bot: "grok", baseDir: "~/custom/dir/", home: "/home/v" }),
		"/home/v/custom/dir/grok.env",
	);
	assert.equal(resolveBotConfigPath({ bot: "grok", baseDir: "/abs/dir", home: "/home/v" }), "/abs/dir/grok.env");
});

it("parses the prefixed webhook keys, stripping quotes and comments", () => {
	const contents = [
		"# last30days bot",
		"LAST30DAYS_WEBHOOK_URL=https://api2.cursor.sh/automations/webhook/abc",
		'export LAST30DAYS_ROUTINE_KEY="routine-key-123"',
		"",
	].join("\n");
	assert.deepEqual(parseBotConfig(contents, "last30days"), {
		url: "https://api2.cursor.sh/automations/webhook/abc",
		key: "routine-key-123",
	});
});

it("accepts plain WEBHOOK_URL / ROUTINE_KEY as a fallback in the same file", () => {
	const contents = "WEBHOOK_URL=https://hook/x\nROUTINE_KEY='k'\n";
	assert.deepEqual(parseBotConfig(contents, "grok"), { url: "https://hook/x", key: "k" });
	// The prefixed keys win over the plain fallback when both are present.
	const both =
		"GROK_WEBHOOK_URL=https://pref/url\nWEBHOOK_URL=https://plain/url\nGROK_ROUTINE_KEY=pk\nROUTINE_KEY=plk\n";
	assert.deepEqual(parseBotConfig(both, "grok"), { url: "https://pref/url", key: "pk" });
});

it("returns null when either key is missing", () => {
	assert.equal(parseBotConfig("LAST30DAYS_WEBHOOK_URL=https://x", "last30days"), null);
	assert.equal(parseBotConfig("LAST30DAYS_ROUTINE_KEY=k", "last30days"), null);
	assert.equal(parseBotConfig("", "last30days"), null);
});

it("readBotConfig returns the parsed webhook via an injected reader", () => {
	const config = readBotConfig({
		bot: "last30days",
		home: "/home/v",
		readFile: (p) => {
			assert.equal(p, "/home/v/.config/grok-bot/last30days.env");
			return "LAST30DAYS_WEBHOOK_URL=https://hook/u\nLAST30DAYS_ROUTINE_KEY=kk\n";
		},
	});
	assert.deepEqual(config, { url: "https://hook/u", key: "kk" });
});

it("readBotConfig returns null (never throws) on a missing/unreadable file", () => {
	const config = readBotConfig({
		bot: "nope",
		home: "/home/v",
		readFile: () => {
			throw new Error("ENOENT");
		},
	});
	assert.equal(config, null);
});

it("readBotConfig refuses an unsafe bot name (path traversal guard)", () => {
	let read = false;
	const guarded = readBotConfig({
		bot: "../../etc/passwd",
		home: "/home/v",
		readFile: () => {
			read = true;
			return "WEBHOOK_URL=x\nROUTINE_KEY=y";
		},
	});
	assert.equal(guarded, null);
	assert.equal(read, false, "the reader must not be called for an unsafe bot name");
});

it("buildWakeBody names the bot and instructs the native callback", () => {
	const body = buildWakeBody({ bot: "last30days", taskId: "42" });
	assert.equal(body.source, "roam-board");
	assert.equal(body.taskId, "42");
	assert.match(String(body.text), /bot=last30days/);
	assert.match(String(body.text), /callbackUrl/);
	// No fields are included that were not supplied.
	assert.equal(body.task, undefined);
	assert.equal(body.callbackUrl, undefined);
	assert.equal(body.nonce, undefined);
});

it("buildWakeBody carries callbackUrl + nonce and a native instruction when both are given", () => {
	const body = buildWakeBody({
		bot: "last30days",
		taskId: "42",
		callbackUrl: "https://forge.tail87a29.ts.net/x/viperfx.board/result/42",
		nonce: "nonce-abc",
	});
	assert.equal(body.callbackUrl, "https://forge.tail87a29.ts.net/x/viperfx.board/result/42");
	assert.equal(body.nonce, "nonce-abc");
	assert.match(String(body.text), /callbackUrl/);
});

it("buildWakeBody carries the task text so the bot needs no board access", () => {
	const body = buildWakeBody({
		bot: "last30days",
		taskId: "42",
		task: "research X in the last 30 days",
		callbackUrl: "https://forge.tail87a29.ts.net/x/viperfx.board/result/42",
		nonce: "nonce-abc",
	});
	assert.equal(body.task, "research X in the last 30 days");
	assert.equal(body.callbackUrl, "https://forge.tail87a29.ts.net/x/viperfx.board/result/42");
	assert.equal(body.nonce, "nonce-abc");
});

it("buildWakeBody includes each of task / callbackUrl / nonce only when supplied", () => {
	const onlyUrl = buildWakeBody({ bot: "g", taskId: "1", callbackUrl: "https://x/r/1" });
	assert.equal(onlyUrl.callbackUrl, "https://x/r/1");
	assert.equal(onlyUrl.nonce, undefined);
	assert.equal(onlyUrl.task, undefined);
	const onlyTask = buildWakeBody({ bot: "g", taskId: "1", task: "t" });
	assert.equal(onlyTask.task, "t");
	assert.equal(onlyTask.callbackUrl, undefined);
});

it("wakeBot forwards callbackUrl + nonce into the POSTed wake body", async () => {
	const { impl, calls } = mockFetch([{ ok: true }]);
	await wakeBot({
		bot: "last30days",
		taskId: "99",
		home: "/home/v",
		callbackUrl: "https://forge.tail87a29.ts.net/x/viperfx.board/result/99",
		nonce: "the-nonce",
		readFile: () => "LAST30DAYS_WEBHOOK_URL=https://hook/w\nLAST30DAYS_ROUTINE_KEY=rk\n",
		fetchImpl: impl,
	});
	const body = calls[0]?.body as { callbackUrl?: string; nonce?: string };
	assert.equal(body.callbackUrl, "https://forge.tail87a29.ts.net/x/viperfx.board/result/99");
	assert.equal(body.nonce, "the-nonce");
});

it("postWake POSTs the webhook with the bearer key, JSON body, and returns ok", async () => {
	const { impl, calls } = mockFetch([{ ok: true, status: 200 }]);
	const ok = await postWake({
		config: { url: "https://hook/u", key: "secret-key" },
		body: { source: "roam-board", taskId: "42" },
		fetchImpl: impl,
		timeoutMs: 4000,
	});
	assert.equal(ok, true);
	assert.equal(calls[0]?.method, "POST");
	assert.equal(calls[0]?.url, "https://hook/u");
	assert.equal(calls[0]?.headers.authorization, "Bearer secret-key");
	assert.equal(calls[0]?.headers["content-type"], "application/json");
	assert.deepEqual(calls[0]?.body, { source: "roam-board", taskId: "42" });
});

it("postWake returns false on a non-2xx response", async () => {
	const { impl } = mockFetch([{ ok: false, status: 500 }]);
	assert.equal(await postWake({ config: { url: "https://h", key: "k" }, body: {}, fetchImpl: impl }), false);
});

it("wakeBot wakes end-to-end: reads config, POSTs, returns true", async () => {
	const { impl, calls } = mockFetch([{ ok: true }]);
	const woke = await wakeBot({
		bot: "last30days",
		taskId: "99",
		home: "/home/v",
		readFile: () => "LAST30DAYS_WEBHOOK_URL=https://hook/w\nLAST30DAYS_ROUTINE_KEY=rk\n",
		fetchImpl: impl,
	});
	assert.equal(woke, true);
	assert.equal(calls[0]?.url, "https://hook/w");
	assert.equal(calls[0]?.headers.authorization, "Bearer rk");
	assert.match(String((calls[0]?.body as { text?: string }).text), /bot=last30days/);
});

it("wakeBot fails open to false when the config file is missing (no fetch attempted)", async () => {
	const { impl, calls } = mockFetch([{ ok: true }]);
	const woke = await wakeBot({
		bot: "last30days",
		taskId: "99",
		home: "/home/v",
		readFile: () => {
			throw new Error("ENOENT");
		},
		fetchImpl: impl,
	});
	assert.equal(woke, false);
	assert.equal(calls.length, 0);
});

it("wakeBot fails open to false when the webhook is non-2xx", async () => {
	const { impl } = mockFetch([{ ok: false, status: 403 }]);
	const woke = await wakeBot({
		bot: "last30days",
		taskId: "99",
		home: "/home/v",
		readFile: () => "LAST30DAYS_WEBHOOK_URL=https://hook/w\nLAST30DAYS_ROUTINE_KEY=rk\n",
		fetchImpl: impl,
	});
	assert.equal(woke, false);
});

it("wakeBot fails open to false when fetch throws (network/timeout), never propagating", async () => {
	const { impl } = mockFetch([{ throws: true }]);
	const woke = await wakeBot({
		bot: "last30days",
		taskId: "99",
		home: "/home/v",
		readFile: () => "LAST30DAYS_WEBHOOK_URL=https://hook/w\nLAST30DAYS_ROUTINE_KEY=rk\n",
		fetchImpl: impl,
	});
	assert.equal(woke, false);
});
