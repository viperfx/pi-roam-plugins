import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo } from "@earendil-works/pi-roam/v1/providers";
import {
	autoEnabled,
	effectiveRoutedModels,
	exposedModels,
	isExposed,
	isRoutedModel,
	maskingOf,
	normalizeStewardConfig,
	offeredRoutedModels,
} from "../model.ts";

const info = (id: string): ModelInfo => ({
	model: id as ModelInfo["model"],
	name: id,
	reasoning: false,
	thinkingLevels: ["off"],
	contextWindow: 1000,
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
});
const cfg = normalizeStewardConfig({
	upstream: "up1",
	upstreamName: "Up",
	upstreamKind: "pi.providers.anthropic",
	providerType: "anthropic",
	whitelist: [{ model: "a" }, { model: "gone" }, { model: "a" }],
	order: ["gone", "a", "nope"],
	routerEnabled: true,
	routerModel: "cheap",
	fallbackModel: "nope",
	revision: 3,
	updatedAt: 10,
});

test("empty whitelist fails closed", () => {
	const empty = normalizeStewardConfig({ upstream: "u", whitelist: [] });
	assert.deepEqual(exposedModels(empty, [info("a")]), []);
	assert.equal(isExposed(empty, "a" as never), false);
});
test("whitelist filtering, dedupe, order and fallback normalization", () => {
	assert.deepEqual(
		cfg.whitelist.map((i) => i.model),
		["a", "gone"],
	);
	assert.deepEqual(
		exposedModels(cfg, [info("a"), info("b")]).map((i) => i.model),
		["a"],
	);
	assert.deepEqual(cfg.order, ["gone", "a"]);
	assert.equal(cfg.fallbackModel, "");
	assert.equal(isExposed(cfg, "b" as never), false);
});
test("masking sets incl unavailable upstream", () => {
	assert.deepEqual(maskingOf(cfg, [info("a"), info("b")]), { exposed: ["a"], masked: ["b"], unavailable: ["gone"] });
	assert.deepEqual(maskingOf(cfg, undefined), { exposed: [], masked: [], unavailable: ["a", "gone"] });
});
test("provider kind and type come from the provider, not a kind-name heuristic", () => {
	const external = normalizeStewardConfig({
		upstream: "external",
		upstreamKind: "rcarmo.example.models",
		providerType: "example",
		whitelist: [{ model: "external-chat" }],
	});
	assert.equal(external.upstreamKind, "rcarmo.example.models");
	assert.equal(external.providerType, "example");
	assert.deepEqual(
		exposedModels(external, [info("external-chat"), info("another-model")]).map(({ model }) => model),
		["external-chat"],
	);
});

test("auto id is reserved", () => {
	const reserved = normalizeStewardConfig({
		upstream: "u",
		whitelist: [{ model: "auto" }, { model: "a" }],
		routerModel: "auto",
	});
	assert.deepEqual(
		reserved.whitelist.map((i) => i.model),
		["a"],
	);
	assert.equal(reserved.routerModel, "");
});

test("pass2: auto does not consume cap, order/fallback trimmed, defaults unshared", () => {
	const many = [{ model: "auto" }, ...Array.from({ length: 512 }, (_, i) => ({ model: `m${i}` }))];
	const cfg2 = normalizeStewardConfig({ upstream: "u", whitelist: many, order: [" m0 "], fallbackModel: " m1 " });
	assert.equal(cfg2.whitelist.length, 512);
	assert.equal(cfg2.order[0], "m0");
	assert.equal(cfg2.fallbackModel, "m1");
	const empty1 = normalizeStewardConfig(null);
	empty1.whitelist.push({ model: "x" as never });
	assert.equal(normalizeStewardConfig(null).whitelist.length, 0);
	assert.equal(normalizeStewardConfig({ upstream: "u", revision: 1e21 }).revision, 2_147_483_646);
});

test("legacy configs keep the same Auto order and fallback until the routed list is edited", () => {
	const old = normalizeStewardConfig({ ...cfg, fallbackModel: "a" });
	assert.equal(old.routedModels, undefined);
	assert.deepEqual(effectiveRoutedModels(old), old.whitelist);
	assert.deepEqual(old.order, ["gone", "a"]);
	assert.equal(old.fallbackModel, "a");
	assert.equal(autoEnabled(old), true);

	const independent = normalizeStewardConfig({
		...old,
		routedModels: [{ model: "b", modelName: "B" }, { model: "gone" }, { model: "b" }, { model: "auto" }],
	});
	assert.deepEqual(independent.order, ["gone", "b"]);
	assert.equal(independent.fallbackModel, "");
	assert.equal(isRoutedModel(independent, "b" as never), true);
	assert.equal(isExposed(independent, "b" as never), false);
	assert.deepEqual(
		offeredRoutedModels(independent, [info("a"), info("b")]).map(({ model }) => model),
		["b"],
	);
	const withoutRoster = normalizeStewardConfig({ ...independent, whitelist: [] });
	assert.equal(autoEnabled(withoutRoster), true);
	assert.deepEqual(withoutRoster.routedModels, independent.routedModels);

	const empty = normalizeStewardConfig({ ...old, routedModels: [] });
	assert.deepEqual(effectiveRoutedModels(empty), []);
	assert.deepEqual(empty.order, []);
	assert.equal(empty.fallbackModel, "");
	assert.equal(autoEnabled(empty), false);
	assert.equal(isExposed(empty, "a" as never), true);
	assert.deepEqual(normalizeStewardConfig(JSON.parse(JSON.stringify(empty))).routedModels, []);
});
