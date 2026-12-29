// Per-person short-lived staging for restic credentials on the server.
// A credential never passes through the repository Thing's make input or state: it is staged under
// a one-time handle bound to the staging person, then sealed into `pi.secrets` on make or replace.

import { randomBytes } from "node:crypto";
import { invalid, type PersonId } from "@earendil-works/pi-roam/v1";
import { type Credential, validateCredential } from "./validate.ts";

export const MAX_STAGED_CREDENTIALS_PER_PERSON = 5;
export const STAGED_CREDENTIAL_TTL_MS = 15 * 60_000;

interface Entry {
	readonly person: PersonId;
	readonly credential: Credential;
	readonly timer: ReturnType<typeof setTimeout>;
}

export class CredentialStaging {
	readonly #entries = new Map<string, Entry>();
	readonly #byPerson = new Map<PersonId, Set<string>>();
	readonly #ttlMs: number;
	readonly #maxPerPerson: number;

	constructor(options?: { readonly ttlMs?: number; readonly maxPerPerson?: number }) {
		this.#ttlMs = options?.ttlMs ?? STAGED_CREDENTIAL_TTL_MS;
		this.#maxPerPerson = options?.maxPerPerson ?? MAX_STAGED_CREDENTIALS_PER_PERSON;
	}

	stage(
		person: PersonId,
		input: { readonly password: string; readonly env?: Readonly<Record<string, string>> },
	): string {
		const credential = validateCredential(input);
		const handles = this.#byPerson.get(person);
		if ((handles?.size ?? 0) >= this.#maxPerPerson) {
			throw invalid("args", "restic: too many staged credentials; create or discard one first");
		}
		const handle = randomBytes(24).toString("hex");
		const timer = setTimeout(() => this.#remove(handle), this.#ttlMs);
		timer.unref();
		this.#entries.set(handle, { person, credential, timer });
		let set = this.#byPerson.get(person);
		if (!set) {
			set = new Set();
			this.#byPerson.set(person, set);
		}
		set.add(handle);
		return handle;
	}

	/** Consumes a staged credential for sealing; only its staging person may take it. */
	take(person: PersonId, handle: string): Credential {
		const entry = this.#entries.get(handle);
		if (!entry || entry.person !== person) {
			throw invalid("args", "restic: staged credential expired or belongs to another person; stage it again");
		}
		this.#remove(handle);
		return entry.credential;
	}

	drop(person: PersonId, handle: string): boolean {
		const entry = this.#entries.get(handle);
		if (!entry || entry.person !== person) return false;
		this.#remove(handle);
		return true;
	}

	close(): void {
		for (const handle of [...this.#entries.keys()]) this.#remove(handle);
	}

	#remove(handle: string): void {
		const entry = this.#entries.get(handle);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.#entries.delete(handle);
		const handles = this.#byPerson.get(entry.person);
		handles?.delete(handle);
		if (!handles?.size) this.#byPerson.delete(entry.person);
	}
}

/** The sealed form of a credential: JSON bytes for `Secrets.put`, parsed back only on the server. */
export function credentialBytes(credential: Credential): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(credential));
}

export function parseCredentialBytes(bytes: Uint8Array): Credential {
	const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
	const record = parsed as { password?: unknown; env?: unknown };
	if (typeof record.password !== "string") throw new Error("restic: sealed credential is damaged");
	return validateCredential({
		password: record.password,
		env: (record.env ?? {}) as Record<string, string>,
	});
}
