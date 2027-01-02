import assert from "node:assert/strict";
import { test } from "node:test";
import { observedHeaders, trustedFetchKind, verifiedFetchApi } from "../fetch-observer.ts";
import { secretsOfAuth } from "../proxy.ts";

test("fetch observation admits verified built-ins and compatible/Radius, never arbitrary kinds or Bedrock", () => {
	for (const kind of ["pi.providers.compatible", "pi.providers.openai", "pi.providers.anthropic", "pi.radius.models"])
		assert.equal(trustedFetchKind(kind), true, kind);
	for (const kind of ["example.brokerfixture.models", "pi.providers.lookalike", "pi.providers", "pi.radius.fake"])
		assert.equal(trustedFetchKind(kind), false, kind);
	for (const api of [
		"openai-completions",
		"openai-responses",
		"openai-codex-responses",
		"azure-openai-responses",
		"anthropic-messages",
		"google-generative-ai",
		"google-vertex",
		"mistral-conversations",
		"pi-messages",
	])
		assert.equal(verifiedFetchApi(api), true, api);
	for (const api of ["bedrock-converse-stream", "broker-test-api", "example-custom"])
		assert.equal(verifiedFetchApi(api), false, api);
});

test("observation excludes exact public defaults and retains configured and effective credentials", () => {
	const token = "fixture-credential";
	const url = "https://steward-fixture.invalid/private";
	const codex = observedHeaders(
		"openai-codex-responses",
		new Headers({
			originator: "pi",
			"x-stainless-retry-count": "0",
			"x-stainless-runtime": "node",
			accept: "text/event-stream",
			"content-encoding": "zstd",
			"content-type": "application/json",
			"openai-beta": "responses=experimental",
			"chatgpt-account-id": "fixture-account",
			authorization: `Bearer ${token}`,
			"x-custom-token": "7",
		}),
	);
	const effective = secretsOfAuth({ auth: { baseUrl: url, headers: codex } });
	assert.deepEqual(new Set(effective), new Set([url, `Bearer ${token}`, token, "fixture-account", "7"]));
	assert.equal(observedHeaders("openai-codex-responses", new Headers({ originator: "custom" })).originator, "custom");
	assert.equal(observedHeaders("openai-responses", new Headers({ originator: "pi" })).originator, "pi");
	assert.deepEqual(
		observedHeaders(
			"anthropic-messages",
			new Headers({
				"anthropic-dangerous-direct-browser-access": "true",
				"x-app": "cli",
				"x-api-key": token,
			}),
		),
		{ "x-api-key": token },
	);
	// The independent pre-observer auth pass must still collect these values
	// when explicitly configured, even if they equal an adapter default.
	assert.deepEqual(secretsOfAuth({ auth: { headers: { originator: "pi" } } }), ["pi"]);
});

test("Copilot initiator and vision defaults never censor ordinary words in tool rounds", () => {
	for (const role of ["user", "agent"])
		assert.deepEqual(
			observedHeaders(
				"openai-responses",
				new Headers({
					"X-Initiator": role,
					"Openai-Intent": "conversation-edits",
					"Copilot-Vision-Request": "true",
					authorization: "Bearer fixture",
				}),
			),
			{ authorization: "Bearer fixture" },
		);
});
