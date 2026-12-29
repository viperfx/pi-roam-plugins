import { bool, method, obj, Server, str, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ContainerMachineId } from "./machine-contract.ts";
import { portainerPlugin } from "./plugin.ts";

// Worker-only. A nonce can distinguish holds but is never evidence of authority.
export const MachineTargets = portainerPlugin.remote("machine-targets", {
	version: 1,
	params: {
		machine: str<ContainerMachineId>({ min: 1, max: 200 }),
		workspace: str<WorkspaceId>({ min: 1, max: 200 }),
		binding: str({ min: 36, max: 36 }),
	},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { open: method(str({ min: 32, max: 32 }), str()), check: method(undefined, bool()) },
});
