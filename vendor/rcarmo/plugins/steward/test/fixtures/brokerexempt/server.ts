import { bool, constant, defineFacet } from "@earendil-works/pi-roam/v1";
import { DEFAULT_PROMPT_CACHE, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { type ThingImplementArgs, thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelRows, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { exempt, Locked, Scoped } from "./contract.ts";

const EmptyRows = exempt.local("rows", { version: 1, params: {}, members: { rows: ModelRows } });
export default defineFacet((host) => {
	host.serve(EmptyRows, (_params, self) => ({ rows: modelRows(self, constant([])) }));
	const implement = ({
		self,
	}: {
		self: Pick<ThingImplementArgs<typeof Scoped.contract>["self"], "list" | "get">;
	}) => ({
		info: constant({
			providerType: "empty-broker-fixture" as ProviderTypeId,
			providerName: "Empty provider",
			method: "api_key",
			status: "signedIn",
			catalog: { kind: "listed" },
		} as const),
		models: self.list("models", self.get(EmptyRows, {}).rows).value,
		modelsRefreshedAt: constant({ kind: "never" } as const),
		promptCache: constant(DEFAULT_PROMPT_CACHE),
		authorize: async () => {
			throw new Error("a no-Use fixture must never authorize");
		},
		signInAgain: async () => null,
		refreshModels: async () => null,
		setPromptCache: async () => DEFAULT_PROMPT_CACHE,
	});
	thingServer(host, Scoped, { implement });
	thingServer(host, Locked, {
		implement,
		policy: {
			value: {
				fields: { enabled: bool() },
				read: async () => ({ enabled: true }),
				apply: async () => ({ enabled: { kind: "written" as const } }),
			},
			lock: { withholds: ["manage"] },
		},
	});
});
