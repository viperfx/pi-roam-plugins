import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	PersonId,
	Server,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { turnstilePlugin } from "./plugin.ts";

export const PATH = "/_pi-roam/sign-in/turnstile/";
export const PREFERENCES_PATH = "/?modal=pi.chrome.me/turnstile";
export const RETURN_KEY = "rcarmo.turnstile.return-until";
const Name = str({ min: 1, max: 64 });
const Id = str({ min: 1, max: 1024 });
const Code = str({ pattern: "^[0-9]{6}$" });
const Key = obj({
	id: Id,
	name: Name,
	rpId: union([str(), nul()]),
	createdAt: int(),
	lastUsedAt: union([int(), nul()]),
});
const Account = obj({ label: Name, totp: bool(), keys: arr(Key) });
export const Snapshot = obj({
	origin: union([str(), nul()]),
	rpId: union([str(), nul()]),
	person: PersonId,
	owner: bool(),
	freshOwner: bool(),
	paused: bool(),
	account: union([Account, nul()]),
	approved: bool(),
	mayAddKey: bool(),
	mayManage: bool(),
	offerKey: bool(),
});
export type Snapshot = Static<typeof Snapshot>;
const TotpSetup = obj({ attempt: Id, uri: str(), key: str(), expiresAt: int() });
const PasskeySetup = obj({ attempt: Id, options: unknown(), expiresAt: int() });

// Signed-in Pi person only. The server derives the target person and current sign-in from the principal.
export const MyTurnstile = turnstilePlugin.remote("mine", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	state: {},
	methods: {
		read: method(obj({}), Snapshot),
		approve: method(obj({ approval: Id }), Snapshot),
		makeApproval: method(obj({ person: PersonId }), obj({ code: Id, expiresAt: int() })),
		beginTotp: method(obj({}), TotpSetup),
		finishTotp: method(obj({ attempt: Id, code: Code }), Snapshot),
		cancel: method(obj({ attempt: Id })),
		beginPasskey: method(obj({ name: Name }), PasskeySetup),
		finishPasskey: method(obj({ attempt: Id, response: unknown() }), Snapshot),
		renamePasskey: method(obj({ id: Id, name: Name }), Snapshot),
		removePasskey: method(obj({ id: Id }), Snapshot),
		disableTotp: method(obj({}), Snapshot),
		endLocalSignIns: method(obj({})),
		endAllLocalSignIns: method(obj({})),
		resume: method(obj({}), Snapshot),
	},
});
