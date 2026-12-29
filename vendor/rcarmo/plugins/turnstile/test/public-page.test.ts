import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { PATH } from "../contract.ts";
import { turnstilePage } from "../public-page.ts";

test("the sign-in page sends only its public address as the referrer for its same-origin POSTs", () => {
	const location = new URL(`https://pi.example.test:8799${PATH}?query=fixture#fragment`);
	const node = () => ({
		hidden: false,
		value: "",
		textContent: "",
		disabled: false,
		focus() {},
		querySelector: () => ({}),
	});
	const nodes = new Map<string, ReturnType<typeof node>>();
	let captured: { path: string; settings: RequestInit } | undefined;
	const script = /<script nonce="fixture">([\s\S]*?)<\/script>/.exec(turnstilePage("fixture", false))?.[1];
	assert(script);
	runInNewContext(script, {
		document: {
			getElementById(id: string) {
				if (!nodes.has(id)) nodes.set(id, node());
				return nodes.get(id);
			},
		},
		location,
		window: { addEventListener() {} },
		fetch(path: string, settings: RequestInit) {
			captured = { path, settings };
			return Promise.resolve({ ok: true, json: async () => ({ needsAccount: true }) });
		},
	});
	assert(captured);
	assert.equal(captured.path, `${PATH}code/start`);
	assert.equal(captured.settings.referrer, location.origin + PATH);
	assert.equal(captured.settings.referrerPolicy, "same-origin");
	assert.equal(captured.settings.mode, "same-origin");
	assert.equal(captured.settings.credentials, "same-origin");
	assert.equal(captured.settings.redirect, "error");
});
