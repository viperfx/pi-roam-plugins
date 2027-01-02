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

const Passkey = obj({
	id: str(),
	name: str(),
	publicKey: str(),
	counter: int(),
	createdAt: int(),
	lastUsedAt: union([int(), nul()]),
	rpId: union([str(), nul()]),
});
const Totp = obj({ revision: str(), secretToken: str(), step: int() });
const Account = obj({ person: PersonId, subject: str(), label: str(), totp: union([Totp, nul()]), keys: arr(Passkey) });
// `factor` is a stored contract: "totp:<totp revision>" or "key:<passkey id>" (see service.ts).
// Changing that format revokes every issued session on reconcile, so treat it like a schema field.
const Issued = obj({ person: PersonId, id: SignInId, factor: str(), at: int() });
const State = obj({ accounts: arr(Account), issued: arr(Issued), paused: bool(), revision: int() });
export type State = Static<typeof State>;
export type Account = Static<typeof Account>;
export type Passkey = Static<typeof Passkey>;
export type Issued = Static<typeof Issued>;

function fail(): never {
	throw new Error("Unrecognised Turnstile credential data");
}
// An object with exactly `fields`: an unknown field fails like a missing one. In credential data an
// unrecognised field may carry meaning (a disabled key, a revoked enrolment) that dropping would undo.
function record(value: unknown, fields: readonly string[]): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) fail();
	const keys = Object.keys(value);
	if (keys.length !== fields.length || !keys.every((key) => fields.includes(key))) fail();
	return value as Record<string, unknown>;
}
function text(value: unknown): string {
	if (typeof value !== "string") fail();
	return value;
}
function whole(value: unknown): number {
	if (typeof value !== "number" || !Number.isInteger(value)) fail();
	return value;
}
function list(value: unknown): unknown[] {
	if (!Array.isArray(value)) fail();
	return value;
}

// v1 did not store an RP ID. Do not assign those keys to whichever host someone happens to visit next:
// they migrate with `rpId: null` and adopt a relying party only on a successful sign-in there.
//
// Reconstruction is explicit field by field, so every value is copied exactly and nothing from the
// old payload reaches the new document unchecked. Like v1's own closed schema, it fails closed: an
// unknown, missing or wrong-typed field makes the document unreadable (Turnstile fails `broken`, the
// stored data is kept and native owner sign-in still works) rather than migrating without it.
function migrateV1(value: unknown): State {
	const old = record(value, ["accounts", "issued", "paused", "revision"]);
	return {
		accounts: list(old.accounts).map((entry) => {
			const account = record(entry, ["person", "subject", "label", "totp", "keys"]);
			const totp = account.totp === null ? null : record(account.totp, ["revision", "secretToken", "step"]);
			return {
				person: text(account.person) as Account["person"],
				subject: text(account.subject),
				label: text(account.label),
				totp:
					totp === null
						? null
						: { revision: text(totp.revision), secretToken: text(totp.secretToken), step: whole(totp.step) },
				keys: list(account.keys).map((entry) => {
					const key = record(entry, ["id", "name", "publicKey", "counter", "createdAt", "lastUsedAt"]);
					return {
						id: text(key.id),
						name: text(key.name),
						publicKey: text(key.publicKey),
						counter: whole(key.counter),
						createdAt: whole(key.createdAt),
						lastUsedAt: key.lastUsedAt === null ? null : whole(key.lastUsedAt),
						rpId: null,
					};
				}),
			};
		}),
		issued: list(old.issued).map((entry) => {
			const row = record(entry, ["person", "id", "factor", "at"]);
			return {
				person: text(row.person) as Issued["person"],
				id: text(row.id) as Issued["id"],
				factor: text(row.factor),
				at: whole(row.at),
			};
		}),
		paused: typeof old.paused === "boolean" ? old.paused : fail(),
		revision: whole(old.revision),
	};
}

export function migrateCredentials(value: unknown, from: number): State {
	// One step per stored version; a future v3 adds its own `from: 2` step here and bumps `version`
	// below. Never edit a shipped step's meaning: old stores and backups replay it.
	if (from === 1) return migrateV1(value);
	return fail();
}

/**
 * Commit `state` into the document draft. Every field present on `state` is copied, not a
 * hand-maintained list of fields, so a change to a field a later schema version adds is saved
 * instead of being silently ignored. Chord checks a document's schema only for its initial value and
 * migrations, not on each commit, so `state` is checked against `State` here: a field it does not
 * declare, or a missing or wrong-typed one, is refused before anything is written. `revision` is
 * the concurrency fence: it must still match, and it advances by one.
 */
export function applySavedState(draft: State, state: State): void {
	if (checkValue(State, state) !== undefined) throw new Error("Invalid Turnstile credential state");
	if (draft.revision !== state.revision) throw new Error("Credential state changed; retry");
	const target = draft as Record<string, unknown>;
	for (const [field, value] of Object.entries(state)) {
		if (field === "revision") continue;
		target[field] = Array.isArray(value) ? [...value] : value;
	}
	draft.revision += 1;
}

// Stored identity contract: the plugin name (`rcarmo.turnstile`), this document's name
// ("credentials"), the vault thing kind below, the sign-in provider name ("turnstile", service.ts)
// and each account's `subject` are keys in stored rows. Renaming any of them orphans the existing
// credentials instead of moving them. See SECURITY.md, "Upgrades and stored data".
export const Data = turnstilePlugin.document("credentials", {
	version: 2,
	schema: State,
	migrate: migrateCredentials,
	initial: () => ({ accounts: [], issued: [], paused: false, revision: 0 }),
	persist: true,
	checkpointWhen: () => true,
});

// A stable seed gives Secrets.put() a thing whose lifecycle can own the vault entries.
export const VaultAnchor = turnstilePlugin.thing("vault", {
	version: 1,
	seed: { name: "Turnstile vault", input: {} },
	input: obj({}),
	state: {},
	methods: {},
	ticks: {},
});
