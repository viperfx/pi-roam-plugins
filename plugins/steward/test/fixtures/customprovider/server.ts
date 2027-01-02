import { constant, defineFacet } from "@earendil-works/pi-roam/v1";
import { DEFAULT_PROMPT_CACHE, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelInfo, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { Fixture, fixturePlugin, KEY, MODEL } from "./contract.ts";

const Rows = fixturePlugin.local("fixture-rows", { version: 1, params: {}, members: { rows: ModelRows } });
export default defineFacet((host, self) => {
	host.serve(Rows, (_params, rowSelf) => ({ rows: modelRows(rowSelf, constant([modelInfo(MODEL as never)])) }));
	thingServer(host, Fixture, {
		implement: ({ self: obj }) => ({
			info: constant({
				providerType: "broker-test-provider" as ProviderTypeId,
				providerName: "Custom fixture",
				method: "api_key",
				status: "signedIn",
				catalog: { kind: "listed" },
			}),
			models: obj.list("models", obj.get(Rows, {}).rows).value,
			modelsRefreshedAt: constant({ kind: "never" }),
			promptCache: constant(DEFAULT_PROMPT_CACHE),
			authorize: async () => ({ auth: { apiKey: KEY }, env: {}, source: "synthetic" }),
			refreshModels: async () => null,
			signInAgain: async () => null,
			setPromptCache: async () => DEFAULT_PROMPT_CACHE,
		}),
	});
	self.contribute(ModelDefinitions, [
		{
			kind: Fixture.name,
			definition: async (_thing, model) => (model === MODEL.id ? { ...MODEL, input: [...MODEL.input] } : undefined),
		},
	]);
});
