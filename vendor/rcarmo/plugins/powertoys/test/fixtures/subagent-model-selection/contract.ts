import { arr, bool, int, method, nul, obj, opt, plugin, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
export const fixture = plugin("fixture.model-selection");
export const Gate = fixture.remote("gate", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: {
		waiting: method(obj({ min: opt(int({ min: 1 })), name: opt(str()) }), bool()),
		unblock: method(obj({ latest: opt(bool()), name: opt(str()) }), nul()),
		branch: method(obj({}), ConversationKey),
		queued: method(obj({ conversation: ConversationKey }), arr(str())),
		scopeSize: method(obj({ conversation: ConversationKey }), int({ min: 0 })),
	},
});
