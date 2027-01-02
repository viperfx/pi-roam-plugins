import { editor, obj, plugin } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
export const fixturePlugin = plugin("example.rotatingfixture");
export const Fixture = fixturePlugin.thing("models", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	ticks: {},
	input: obj({}),
});
export const KEY = "SYNTHETIC_ROTATING_KEY_";
export const MODEL = {
	id: "custom-model",
	name: "Custom",
	api: "broker-test-api",
	headers: { "x-fixture-model": "synthetic-model-header", "x-fixture-padded": "  SYNTHETIC_MODEL_HEADER_PAD  " },
	provider: "broker-test-provider",
	baseUrl: "test-only:no-network",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
} as const;
