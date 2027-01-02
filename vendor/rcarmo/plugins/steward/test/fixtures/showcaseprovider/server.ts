import { constant, defineFacet } from "@earendil-works/pi-roam/v1";
import { DEFAULT_PROMPT_CACHE, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelInfo, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { MODELS, Showcase, showcasePlugin } from "./contract.ts";

const Rows = showcasePlugin.local("showcase-rows", { version: 1, params: {}, members: { rows: ModelRows } });

export default defineFacet((host, self) => {
	host.serve(Rows, (_params, rowSelf) => ({
		rows: modelRows(rowSelf, constant(MODELS.map((model) => modelInfo(model as never)))),
	}));
	thingServer(host, Showcase, {
		implement: ({ self: obj }) => ({
			info: constant({
				providerType: "showcase-provider" as ProviderTypeId,
				providerName: "Example Cloud",
				method: "api_key",
				status: "signedIn",
				catalog: { kind: "listed" },
			}),
			models: obj.list("models", obj.get(Rows, {}).rows).value,
			modelsRefreshedAt: constant({ kind: "never" }),
			promptCache: constant(DEFAULT_PROMPT_CACHE),
			authorize: async () => ({ auth: { apiKey: "unused" }, env: {}, source: "synthetic" }),
			refreshModels: async () => null,
			signInAgain: async () => null,
			setPromptCache: async () => DEFAULT_PROMPT_CACHE,
		}),
	});
	self.contribute(ModelDefinitions, [
		{
			kind: Showcase.name,
			definition: async (_thing, id) => {
				const model = MODELS.find((m) => m.id === id);
				return model ? { ...model, input: [...model.input] } : undefined;
			},
		},
	]);
});
