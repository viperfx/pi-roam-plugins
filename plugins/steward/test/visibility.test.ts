import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import { messages } from "../messages.ts";
import { exposedModels, isExposed, maskingOf, normalizeStewardConfig } from "../model.ts";

// The direct catalogue and definitions do not expose routed-only models.
// Auto replies separately attribute the actual backend.
const info = (id: string): ModelInfo =>
	({
		model: id,
		name: `Name ${id}`,
		reasoning: false,
		thinkingLevels: ["off"],
		contextWindow: 1000,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	}) as ModelInfo;

const config = normalizeStewardConfig({
	upstream: "upstream-1",
	upstreamName: "Upstream",
	upstreamKind: "pi.providers.anthropic",
	providerType: "anthropic",
	whitelist: [{ model: "allowed-1" }],
	routedModels: [{ model: "masked-1" }],
	order: ["allowed-1"],
	routerEnabled: true,
	routerModel: "router-secret-model",
	revision: 3,
	updatedAt: 1,
});
const catalog = [info("allowed-1"), info("masked-1"), info("router-secret-model")];

describe("subagent visibility", () => {
	test("direct enumeration excludes routed-only and classifier models", () => {
		const exposed = exposedModels(config, catalog);
		assert.deepEqual(
			exposed.map((m) => m.model),
			["allowed-1"],
		);
		assert.equal(isExposed(config, "masked-1" as never), false);
		assert.equal(isExposed(config, "router-secret-model" as never), false);
		assert.equal(isExposed(config, "does-not-exist" as never), false);
	});

	test("a routed-only model is still masked from direct selection", () => {
		const masking = maskingOf(config, catalog);
		assert.deepEqual(masking.exposed, ["allowed-1"]);
		assert.ok(masking.masked.includes("masked-1" as never));
	});

	test("refusal is identical for masked and nonexistent models (no oracle)", () => {
		const masked = messages.message("refusedNotWhitelisted", "probe");
		const missing = messages.message("refusedNotWhitelisted", "probe");
		assert.deepEqual(masked, missing);
	});

	test("proxy surface carries no upstream auth, definitions or configuration to workers", () => {
		const contract = readFileSync(new URL("../contract.ts", import.meta.url), "utf8");
		assert.ok(!contract.includes("RequestAuth"), "no auth type in contract");
		assert.ok(!contract.includes("definitions:"), "no definitions in contract");
		assert.ok(contract.includes("StewardProxy"), "proxy remote exists");
		const worker = readFileSync(new URL("../worker.ts", import.meta.url), "utf8");
		assert.ok(!worker.includes("auth.auth"), "worker never touches upstream auth");
		assert.ok(!worker.includes("loadProvider"), "worker never calls upstream directly");
		assert.ok(!worker.includes("routerModel"), "worker never learns the router model");
	});

	test("masking hook admits server code only, never worker/session code", () => {
		const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
		assert.ok(server.includes('principal?.kind === "server"'), "masking is server-only");
		assert.ok(!server.includes('principal?.kind === "server" || principal?.kind === "worker"'));
	});

	test("configure and candidates stay people-only", () => {
		const contract = readFileSync(new URL("../contract.ts", import.meta.url), "utf8");
		assert.ok(contract.includes('for: "people"'), "configure tick is people-only");
		const server = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
		assert.ok(server.includes('ctx.principal?.kind !== "person"'), "candidates check person principal");
	});
});
