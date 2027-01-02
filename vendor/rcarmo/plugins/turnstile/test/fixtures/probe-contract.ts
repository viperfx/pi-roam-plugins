// Test-only probe over the credentials document, shared by the old-store fixture servers and the
// upgrade test. It is never shipped: the staged plugin's server.ts is replaced with a fixture.
import { bool, method, obj, Server, unknown } from "@earendil-works/pi-roam/v1";
import { turnstilePlugin } from "../../plugin.ts";

export const UpgradeProbe = turnstilePlugin.remote("upgrade-probe", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	methods: {
		seed: method(obj({ value: unknown() }), bool()),
		read: method(obj({}), unknown()),
		touch: method(obj({}), unknown()),
	},
});
