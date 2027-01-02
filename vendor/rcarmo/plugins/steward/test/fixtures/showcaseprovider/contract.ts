import { editor, obj, plugin } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";

export const showcasePlugin = plugin("example.stewardshowcase");
export const Showcase = showcasePlugin.thing("models", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	ticks: {},
	input: obj({}),
});

const model = (id: string, name: string, input: number, output: number, contextWindow: number, reasoning: boolean) =>
	({
		id,
		name,
		api: "showcase-api",
		provider: "showcase-provider",
		baseUrl: "test-only:no-network",
		reasoning,
		input: ["text"],
		cost: { input, output, cacheRead: input / 10, cacheWrite: input },
		contextWindow,
		maxTokens: 32_768,
	}) as const;

// Synthetic names and prices: a plausible spread for the whitelist, order and router pickers.
export const MODELS = [
	model("atlas-nano", "Atlas Nano", 0.05, 0.4, 128_000, false),
	model("atlas-mini", "Atlas Mini", 0.25, 2, 200_000, false),
	model("atlas-flash", "Atlas Flash", 0.3, 2.5, 1_000_000, false),
	model("atlas", "Atlas", 1.25, 10, 400_000, true),
	model("atlas-code", "Atlas Code", 1.5, 12, 400_000, true),
	model("atlas-pro", "Atlas Pro", 5, 25, 1_000_000, true),
	model("atlas-vision", "Atlas Vision", 2, 8, 128_000, false),
	model("atlas-research", "Atlas Research", 10, 40, 200_000, true),
] as const;
