// A local contract installed only in the staged upgrade test, never in the shipped facet.
import { method, obj, str, unknown } from "@earendil-works/pi-roam/v1";
import { portainerPlugin } from "../../plugin.ts";

export const SandboxStoreProbe = portainerPlugin.local("sandbox-store-probe", {
	version: 1,
	params: {},
	members: {
		getValue: method(obj({ machine: str() }), unknown()),
		setValue: method(obj({ machine: str(), value: unknown() })),
		getTarget: method(obj({ machine: str() }), unknown()),
		setTarget: method(obj({ machine: str(), value: unknown() })),
		pauseBeforeCommit: method(obj({})),
		resumeCommit: method(obj({})),
		seedSetup: method(obj({ machine: str(), value: unknown() })),
		setup: method(obj({}), unknown()),
		cutover: method(obj({}), unknown()),
		checkLoad: method(obj({ machine: str() })),
		getRegistry: method(obj({}), unknown()),
		setRegistry: method(obj({ value: unknown() })),
	},
});
