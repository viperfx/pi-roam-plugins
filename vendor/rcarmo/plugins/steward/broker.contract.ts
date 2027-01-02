// Server-only bootstrap. A caller never receives the socket path or challenge.
import { bool, method, obj, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { stewardPlugin } from "./plugin.ts";

export const StewardBroker = stewardPlugin.remote("broker", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		localProof: method(obj({ path: str({ max: 104 }), challenge: str({ max: 128 }) }), obj({ ok: bool() })),
	},
});
