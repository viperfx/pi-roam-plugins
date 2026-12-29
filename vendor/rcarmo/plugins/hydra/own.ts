import { bool, method, obj, Server, str, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { HydraId } from "./contract.ts";
import { hydraPlugin } from "./plugin.ts";
export const Targets = hydraPlugin.remote("targets", {
	version: 3,
	params: {
		workspace: str<WorkspaceId>({ min: 1, max: 128 }),
		machine: str<HydraId>({ min: 1, max: 128 }),
		binding: str({ min: 1, max: 64 }),
	},
	hostAddress: () => Server(),
	admission: obj({}),
	// Private worker protocol. Every use checks live Work, even when pi-env already has a stream.
	methods: { open: method(undefined, str()), check: method(undefined, bool()) },
});
