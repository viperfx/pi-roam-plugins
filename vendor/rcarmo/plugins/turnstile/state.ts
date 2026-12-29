import {
	arr,
	bool,
	checkValue,
	int,
	nul,
	obj,
	PersonId,
	SignInId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { turnstilePlugin } from "./plugin.ts";

const PasskeyFields = {
	id: str(),
	name: str(),
	publicKey: str(),
	counter: int(),
	createdAt: int(),
	lastUsedAt: union([int(), nul()]),
};
const Passkey = obj({ ...PasskeyFields, rpId: union([str(), nul()]) });
const Totp = obj({ revision: str(), secretToken: str(), step: int() });
const AccountFields = { person: PersonId, subject: str(), label: str(), totp: union([Totp, nul()]) };
const Account = obj({ ...AccountFields, keys: arr(Passkey) });
const Issued = obj({ person: PersonId, id: SignInId, factor: str(), at: int() });
const StateFields = { issued: arr(Issued), paused: bool(), revision: int() };
const StateV1 = obj({ ...StateFields, accounts: arr(obj({ ...AccountFields, keys: arr(obj(PasskeyFields)) })) });
const State = obj({ ...StateFields, accounts: arr(Account) });

// v1 did not store an RP ID. Do not assign those keys to whichever host someone happens to visit next.
export function migrateCredentials(value: unknown, from: number): Static<typeof State> {
	if (from !== 1 || checkValue(StateV1, value) !== undefined)
		throw new Error("Unrecognised Turnstile credential data");
	const old = value as Static<typeof StateV1>;
	return {
		...old,
		accounts: old.accounts.map((a) => ({ ...a, keys: a.keys.map((key) => ({ ...key, rpId: null })) })),
	};
}

export const Data = turnstilePlugin.document("credentials", {
	version: 2,
	schema: State,
	migrate: migrateCredentials,
	initial: () => ({ accounts: [], issued: [], paused: false, revision: 0 }),
	persist: true,
	checkpointWhen: () => true,
});
export type State = Static<typeof State>;
export type Account = Static<typeof Account>;
export type Passkey = Static<typeof Passkey>;
export type Issued = Static<typeof Issued>;

// A stable seed gives Secrets.put() a thing whose lifecycle can own the vault entries.
export const VaultAnchor = turnstilePlugin.thing("vault", {
	version: 1,
	seed: { name: "Turnstile vault", input: {} },
	input: obj({}),
	state: {},
	methods: {},
	ticks: {},
});
