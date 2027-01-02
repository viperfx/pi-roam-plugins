import { createHash } from "node:crypto";
import {
	BACKGROUND_CONTEXT,
	type Context,
	forbidden,
	invalid,
	type PersonId,
	type SignInId,
	type ThingId,
} from "@earendil-works/pi-roam/v1";
import {
	type AuthenticationResponseJSON,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	type RegistrationResponseJSON,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { generateSecret, generateURI, verifySync } from "otplib";
import type { Snapshot } from "./contract.ts";
import { accountLabel, Budget, type Config, Expiring, FRESH, MINUTE, randomId, Serial, validCode } from "./guards.ts";
import type { Account, Issued, Passkey, State } from "./state.ts";

export const provider = "turnstile";
const DUMMY = generateSecret();
const MAX_KEYS = 32;
const MAX_ACCOUNTS = 128;
const MAX_SESSIONS = 128;
const encode = new TextEncoder();
const decode = new TextDecoder();
// Stored contract (issued[].factor in state.ts): changing either format revokes every session
// issued under the old one when sign-ins reconcile. Do not change without a migration story.
const totpFactor = (revision: string) => `totp:${revision}`;
const passkeyFactor = (id: string) => `key:${id}`;
const userHandle = (subject: string) => Buffer.from(subject, "base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");

export type Actor = { person: PersonId; signIn: SignInId; origin: string; displayName?: string };
export type Browser = { id: string; peer: string; origin: string };
type Attempt =
	| { kind: "code"; browser: string; origin: string; subject: string | null; labelKey: string }
	| { kind: "passkey"; browser: string; origin: string; challenge: string };
type Setup =
	| { kind: "totp"; actor: Actor; secret: string }
	| { kind: "passkey"; actor: Actor; name: string; challenge: string };

type Bridge = {
	read(): State;
	save(state: State, ctx: Context): Promise<void>;
	owner(ctx: Context): Promise<PersonId>;
	exists(person: PersonId, ctx: Context): Promise<boolean>;
	nativeOwnerAge(actor: Actor, ctx: Context): Promise<number>;
	subjects(ctx: Context): Promise<readonly string[]>;
	bound(subject: string, ctx: Context): Promise<PersonId | null>;
	bind(subject: string, person: PersonId, ctx: Context): Promise<void>;
	complete(subject: string, ctx: Context): Promise<{ person: PersonId; signIn: SignInId; token: string } | undefined>;
	revoke(person: PersonId, signIn: SignInId, ctx: Context): Promise<unknown>;
	revokeIdentity(subject: string, ctx: Context): Promise<unknown>;
	anchor(): ThingId | undefined;
	put(thing: ThingId, bytes: Uint8Array, ctx: Context): Promise<string>;
	get(thing: ThingId, token: string, ctx: Context): Promise<Uint8Array>;
	remove(thing: ThingId, token: string, ctx: Context): Promise<unknown>;
};

function hasFactor(account: Account | undefined, factor: string) {
	return (
		account !== undefined &&
		((account.totp !== null && totpFactor(account.totp.revision) === factor) ||
			account.keys.some((key) => passkeyFactor(key.id) === factor))
	);
}
function canIssue(state: State, account: Account, factor: string) {
	const current = state.accounts.find((row) => row.person === account.person);
	return !state.paused && current?.subject === account.subject && hasFactor(current, factor);
}
function same(a: Actor, b: Actor) {
	return a.person === b.person && a.signIn === b.signIn && a.origin === b.origin;
}
function reject(message: string): never {
	throw forbidden(message);
}
function bad(message: string): never {
	throw invalid("args", message);
}
function named(name: string) {
	const clean = name.trim();
	if (!clean || clean.length > 64 || /[\p{C}]/u.test(clean)) bad("Enter a shorter passkey name.");
	return clean;
}
/** Names are assigned only during authenticated enrolment; existing selectors never change. */
function assignedLabel(name: string | undefined, accounts: readonly Account[]) {
	const slug = name
		?.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9._+@-]+/g, "-")
		.replace(/^[^a-z0-9]+|[._+@-]+$/g, "");
	const base = accountLabel(slug?.slice(0, 64) ?? "") ?? "pi-user";
	const taken = new Set(accounts.map((a) => a.label));
	for (let i = 1; i <= accounts.length + 1; i++) {
		const suffix = i === 1 ? "" : `-${i}`;
		const label = base.slice(0, 64 - suffix.length) + suffix;
		if (!taken.has(label)) return label;
	}
	throw new Error("No local sign-in name is available");
}
function codeStep(secret: string, code: string, afterTimeStep: number) {
	if (!validCode(code)) return;
	const result = verifySync({
		secret,
		token: code,
		epochTolerance: [30, 0],
		afterTimeStep: afterTimeStep < 0 ? undefined : afterTimeStep,
	});
	if (result.valid && "timeStep" in result) return result.timeStep;
}
function credentialId(response: unknown): string | undefined {
	if (!response || typeof response !== "object" || !("id" in response)) return;
	const id = response.id;
	if (typeof id === "string" && id.length <= 1024 && /^[\w-]+$/.test(id)) return id;
}

export class LocalAuth {
	#bridge: Bridge;
	#config: Config;
	#queue = new Serial();
	#attempts = new Expiring<Attempt>(768);
	#setups = new Expiring<Setup>(256);
	#approvals = new Expiring<PersonId>(128);
	#grants = new Expiring<Actor>(256);
	#grantBySignIn = new Map<SignInId, string>();
	#rates = new Budget();
	#ceremonyGeneration = 0;
	constructor(bridge: Bridge, config: Config) {
		this.#bridge = bridge;
		this.#config = config;
	}

	#configured(origin: string) {
		return this.#config.site(origin) ?? reject("Use a registered direct address for local sign-in.");
	}
	#requireActive(origin: string) {
		const site = this.#configured(origin);
		if (this.#bridge.read().paused) reject("Turnstile is paused.");
		return site;
	}
	#rpId(key: Passkey) {
		return key.rpId ?? this.#config.legacyRpId;
	}
	// Only a key with a stored, currently admitted RP ID counts as a usable factor. A legacy
	// `rpId: null` key may still sign in at the PI_TURNSTILE_ORIGIN host and adopt that RP ID on
	// first use (#usedKey), but until it has proved itself there it must not satisfy a last-factor
	// guard: a wrong PI_TURNSTILE_ORIGIN would otherwise let the other methods be removed and lock
	// the person out.
	#usableKeys(account: Account | undefined) {
		if (!account?.keys.length) return [];
		const admitted = this.#config.admittedRpIds();
		return account.keys.filter((key) => key.rpId !== null && admitted.has(key.rpId));
	}
	// Keys that can sign in at a registered address now, including a legacy key at the
	// PI_TURNSTILE_ORIGIN host. Enrolment authority uses this wider set: a person who still holds a
	// working passkey must sign in with it, not with a code, before adding another.
	#signInKeys(account: Account | undefined) {
		if (!account?.keys.length) return [];
		const admitted = this.#config.admittedRpIds();
		return account.keys.filter((key) => {
			const rpId = this.#rpId(key);
			return rpId !== null && admitted.has(rpId);
		});
	}
	// Run every step that must follow a committed credential change, even when an earlier one fails,
	// then report the failures together.
	async #afterCommit(...steps: (() => Promise<void>)[]) {
		const failures: string[] = [];
		for (const step of steps) {
			try {
				await step();
			} catch (error) {
				failures.push(error instanceof Error ? error.message : String(error));
			}
		}
		if (failures.length > 0) throw new Error(failures.join(" "));
	}
	// Remove every named vault secret, even when some removals fail, then report the failures
	// together. Stopping at the first failure would leave the remaining secrets behind even when the
	// vault could have removed them. Removal is safe to repeat.
	async #removeSecrets(tokens: readonly string[], ctx: Context) {
		if (tokens.length === 0) return;
		const thing = this.#anchor();
		let failures = 0;
		for (const token of tokens) {
			try {
				await this.#bridge.remove(thing, token, ctx);
			} catch {
				failures++;
			}
		}
		if (failures > 0)
			throw new Error(
				`Could not remove ${failures} authenticator secret${failures === 1 ? "" : "s"} from the vault`,
			);
	}
	#account(person: PersonId) {
		return this.#bridge.read().accounts.find((a) => a.person === person);
	}
	#anchor() {
		return this.#bridge.anchor() ?? reject("Local sign-in storage is not ready.");
	}
	#freshAt(at: unknown) {
		// Freshness must be proved by a stored timestamp, including after a hot update.
		if (typeof at !== "number" || !Number.isSafeInteger(at)) return false;
		const age = Date.now() - at;
		return age >= 0 && age < FRESH;
	}
	async #authority(actor: Actor, ctx: Context) {
		if (!(await this.#bridge.exists(actor.person, ctx))) reject("This Pi account is unavailable.");
		const owner = actor.person === (await this.#bridge.owner(ctx));
		const age = owner ? await this.#bridge.nativeOwnerAge(actor, ctx) : Infinity;
		const site = this.#config.site(actor.origin);
		const native = site !== undefined && age >= 0 && age < FRESH;
		const state = this.#bridge.read();
		if (!site || state.paused) return { owner, native, approved: false, manage: false, add: false, offer: false };
		const grantId = this.#grantBySignIn.get(actor.signIn);
		const grant = grantId !== undefined && !!this.#grants.get(grantId, (a) => same(a, actor));
		if (!grant && grantId && !this.#grants.get(grantId, () => true)) this.#grantBySignIn.delete(actor.signIn);
		const account = state.accounts.find((row) => row.person === actor.person);
		const issued = state.issued.find((row) => row.id === actor.signIn && row.person === actor.person);
		const proof = issued && this.#freshAt(issued.at) ? issued.factor : undefined;
		const keys = proof ? this.#signInKeys(account) : [];
		const approved = native || grant;
		const manage = approved || keys.some((key) => passkeyFactor(key.id) === proof);
		const offer =
			site.rpId !== null && keys.length === 0 && !!account?.totp && proof === totpFactor(account.totp.revision);
		return { owner, native, approved, manage, add: site.rpId !== null && (manage || offer), offer };
	}
	async read(actor: Actor, ctx: Context): Promise<Snapshot> {
		const who = await this.#authority(actor, ctx);
		const account = this.#account(actor.person);
		const site = this.#config.site(actor.origin);
		return {
			origin: site?.origin ?? null,
			rpId: site?.rpId ?? null,
			person: actor.person,
			owner: who.owner,
			freshOwner: who.native,
			paused: this.#bridge.read().paused,
			account: account
				? {
						label: account.label,
						totp: account.totp !== null,
						keys: account.keys.map((key) => ({
							id: key.id,
							name: key.name,
							createdAt: key.createdAt,
							lastUsedAt: key.lastUsedAt,
							rpId: this.#rpId(key),
						})),
					}
				: null,
			approved: who.approved,
			mayManage: who.manage,
			mayAddKey: who.add,
			offerKey: who.offer,
		};
	}
	async #change(change: (state: State) => State, ctx: Context) {
		await this.#bridge.save(change(this.#bridge.read()), ctx);
	}
	async #update(account: Account, ctx: Context, expected: Account | undefined) {
		await this.#change((state) => {
			const current = state.accounts.find((row) => row.person === account.person);
			// Check against the credential snapshot that was proved, not the latest document revision alone.
			if (JSON.stringify(current) !== JSON.stringify(expected)) reject("Sign-in methods changed. Try again.");
			if (state.accounts.some((row) => row.person !== account.person && row.label === account.label))
				reject("Choose a different sign-in name.");
			return { ...state, accounts: [...state.accounts.filter((row) => row.person !== account.person), account] };
		}, ctx);
	}
	async #credentialAuthority(actor: Actor, ctx: Context, scope: "add" | "manage") {
		this.#requireActive(actor.origin);
		const authority = await this.#authority(actor, ctx);
		this.#requireActive(actor.origin);
		if (!authority[scope]) {
			if (scope === "add")
				reject("Sign in with a passkey, use a fresh Pi owner link, or get an approval from the owner.");
			reject("Sign in again before changing your sign-in methods.");
		}
		return authority;
	}
	async #boundAccount(actor: Actor, account: Account, ctx: Context) {
		if ((await this.#bridge.bound(account.subject, ctx)) !== actor.person)
			reject("This account link is unavailable.");
		this.#requireActive(actor.origin);
		return account;
	}
	async #mustAccount(actor: Actor, ctx: Context, scope: "add" | "manage") {
		await this.#credentialAuthority(actor, ctx, scope);
		const account = this.#account(actor.person) ?? reject("Set up a sign-in method first.");
		return this.#boundAccount(actor, account, ctx);
	}
	async #createAccount(actor: Actor, ctx: Context) {
		const { accounts } = this.#bridge.read();
		if (accounts.length >= MAX_ACCOUNTS) reject("This Pi has reached its Turnstile account limit.");
		const label = assignedLabel(actor.displayName, accounts);
		const subject = randomId();
		if ((await this.#bridge.bound(subject, ctx)) !== null) reject("Could not link this Pi account.");
		await this.#bridge.bind(subject, actor.person, ctx);
		const account: Account = { person: actor.person, subject, label, keys: [], totp: null };
		await this.#update(account, ctx, undefined);
		return account;
	}
	async #enrolAccount(actor: Actor, ctx: Context, scope: "add" | "manage") {
		const authority = await this.#credentialAuthority(actor, ctx, scope);
		const account = this.#account(actor.person);
		if (account) return this.#boundAccount(actor, account, ctx);
		if (!authority.approved) reject("Use a fresh Pi owner link or get an approval from the owner.");
		return this.#createAccount(actor, ctx);
	}
	makeApproval(actor: Actor, person: PersonId, ctx: Context) {
		return this.#queue.run(async () => {
			this.#requireActive(actor.origin);
			const auth = await this.#authority(actor, ctx);
			if (!auth.native) reject("Use a fresh Pi owner link to approve a person.");
			if (!(await this.#bridge.exists(person, ctx))) reject("That Pi account is unavailable.");
			this.#requireActive(actor.origin);
			this.#approvals.deleteWhere((p) => p === person);
			const minted = this.#approvals.put(person, FRESH) ?? reject("Too many approvals. Try again shortly.");
			return { code: minted.id, expiresAt: minted.expiresAt };
		});
	}
	#approve(actor: Actor, approval: string) {
		if (!this.#rates.take([[`approval:${actor.person}`, 6]])) reject("Try again in a minute.");
		if (!this.#approvals.get(approval, (person) => person === actor.person, true))
			reject("This approval is invalid or has expired.");
		this.#grants.deleteWhere((a) => same(a, actor));
		const grant = this.#grants.put(actor, FRESH) ?? reject("Too many approvals. Try again shortly.");
		for (const [id, value] of this.#grantBySignIn)
			if (!this.#grants.get(value, () => true)) this.#grantBySignIn.delete(id);
		this.#grantBySignIn.set(actor.signIn, grant.id);
	}
	approve(actor: Actor, approval: string, ctx: Context) {
		return this.#queue.run(async () => {
			this.#requireActive(actor.origin);
			await this.#authority(actor, ctx);
			this.#requireActive(actor.origin);
			this.#approve(actor, approval);
			return this.read(actor, ctx);
		});
	}
	#setup(actor: Actor, value: Setup) {
		this.#setups.deleteWhere((a) => a.kind === value.kind && same(a.actor, actor));
		const entry = this.#setups.put(value, FRESH) ?? reject("Too many setup attempts. Try again shortly.");
		return { attempt: entry.id, expiresAt: entry.expiresAt };
	}
	beginTotp(actor: Actor, ctx: Context) {
		return this.#queue.run(async () => {
			const account = await this.#enrolAccount(actor, ctx, "manage");
			this.#requireActive(actor.origin);
			if (!this.#rates.take([[`setup:${actor.person}`, 8]])) reject("Try again in a minute.");
			const secret = generateSecret();
			const issuer = "Pi Roam";
			const uri = generateURI({ issuer, label: account.label, secret });
			return { ...this.#setup(actor, { kind: "totp", actor, secret }), uri, key: secret };
		});
	}
	cancel(actor: Actor, attempt: string) {
		this.#setups.get(attempt, (a) => same(a.actor, actor), true);
	}
	finishTotp(actor: Actor, id: string, code: string, ctx: Context) {
		return this.#queue.run(async () => {
			const account = await this.#mustAccount(actor, ctx, "manage");
			const pending = this.#setups.get(id, (a) => a.kind === "totp" && same(a.actor, actor));
			if (!pending || pending.kind !== "totp") reject("Start authenticator setup again.");
			if (!this.#rates.take([[`confirm:${actor.person}`, 5]])) reject("Try again in a minute.");
			const step = codeStep(pending.secret, code, -1);
			if (step === undefined) bad("That code didn’t work. Try the latest one.");
			this.cancel(actor, id);
			const thing = this.#anchor();
			const bytes = encode.encode(pending.secret);
			let token: string;
			try {
				token = await this.#bridge.put(thing, bytes, ctx);
			} finally {
				bytes.fill(0);
			}
			const previous = account.totp;
			try {
				await this.#update(
					{ ...account, totp: { revision: randomId(), secretToken: token, step } },
					BACKGROUND_CONTEXT,
					account,
				);
			} catch (error) {
				await this.#bridge.remove(thing, token, BACKGROUND_CONTEXT);
				throw error;
			}
			if (previous)
				await this.#afterCommit(
					() => this.#revokeFactor(account, totpFactor(previous.revision), BACKGROUND_CONTEXT),
					() => this.#removeSecrets([previous.secretToken], BACKGROUND_CONTEXT),
				);
			return this.read(actor, BACKGROUND_CONTEXT);
		});
	}
	beginPasskey(actor: Actor, rawName: string, ctx: Context) {
		return this.#queue.run(async () => {
			const rpId = this.#requireActive(actor.origin).rpId ?? reject("Passkeys are unavailable at this address.");
			const account = await this.#enrolAccount(actor, ctx, "add");
			const name = named(rawName);
			if (account.keys.length >= MAX_KEYS || account.keys.some((k) => k.name.toLowerCase() === name.toLowerCase()))
				bad("Choose a different name or remove an old passkey.");
			if (!this.#rates.take([[`setup:${actor.person}`, 8]])) reject("Try again in a minute.");
			const options = await generateRegistrationOptions({
				rpName: "Pi Roam",
				rpID: rpId,
				userName: account.label,
				userID: userHandle(account.subject),
				userDisplayName: account.label,
				attestationType: "none",
				authenticatorSelection: { residentKey: "required", userVerification: "required" },
				excludeCredentials: account.keys.filter((k) => this.#rpId(k) === rpId).map((k) => ({ id: k.id })),
				timeout: 120_000,
			});
			await this.#credentialAuthority(actor, ctx, "add");
			return { ...this.#setup(actor, { kind: "passkey", actor, name, challenge: options.challenge }), options };
		});
	}
	finishPasskey(actor: Actor, id: string, response: unknown, ctx: Context) {
		return this.#queue.run(async () => {
			const account = await this.#mustAccount(actor, ctx, "add");
			const attempt = this.#setups.get(id, (a) => a.kind === "passkey" && same(a.actor, actor), true);
			if (!attempt || attempt.kind !== "passkey") reject("Start adding the passkey again.");
			if (
				!credentialId(response) ||
				account.keys.length >= MAX_KEYS ||
				account.keys.some((k) => k.name.toLowerCase() === attempt.name.toLowerCase())
			)
				bad("Couldn’t save that passkey.");
			const site = this.#configured(actor.origin);
			const rpId = site.rpId ?? reject("Passkeys are unavailable at this address.");
			const checked = await verifyRegistrationResponse({
				response: response as RegistrationResponseJSON,
				expectedOrigin: site.origin,
				expectedRPID: rpId,
				expectedChallenge: attempt.challenge,
				requireUserVerification: true,
			}).catch(() => undefined);
			const key = checked?.verified ? checked.registrationInfo.credential : undefined;
			if (
				!key ||
				!this.#config.site(site.origin) ||
				this.#bridge.read().accounts.some((a) => a.keys.some((k) => k.id === key.id))
			)
				reject("Couldn’t save that passkey.");
			await this.#credentialAuthority(actor, ctx, "add");
			await this.#update(
				{
					...account,
					keys: [
						...account.keys,
						{
							id: key.id,
							rpId,
							name: attempt.name,
							publicKey: Buffer.from(key.publicKey).toString("base64url"),
							counter: key.counter,
							createdAt: Date.now(),
							lastUsedAt: null,
						},
					],
				},
				ctx,
				account,
			);
			return this.read(actor, ctx);
		});
	}
	renamePasskey(actor: Actor, id: string, rawName: string, ctx: Context) {
		return this.#queue.run(async () => {
			const account = await this.#mustAccount(actor, ctx, "manage");
			const name = named(rawName);
			if (
				!account.keys.some((k) => k.id === id) ||
				account.keys.some((k) => k.id !== id && k.name.toLowerCase() === name.toLowerCase())
			)
				bad("Choose a different passkey name.");
			await this.#update(
				{ ...account, keys: account.keys.map((k) => (k.id === id ? { ...k, name } : k)) },
				ctx,
				account,
			);
			return this.read(actor, ctx);
		});
	}
	async #revokeFactor(account: Account, factor: string, ctx: Context) {
		const issued = this.#bridge.read().issued.filter((i) => i.person === account.person && i.factor === factor);
		await this.#revokeIssued(issued, ctx);
	}
	async #revokeIssued(issued: readonly Issued[], ctx: Context) {
		if (issued.length === 0) return;
		const revoked = new Set<SignInId>();
		for (const entry of issued) {
			await this.#bridge.revoke(entry.person, entry.id, ctx);
			revoked.add(entry.id);
		}
		await this.#change((s) => ({ ...s, issued: s.issued.filter((i) => !revoked.has(i.id)) }), ctx);
	}
	reconcileSignIns(ctx: Context) {
		return this.#queue.run(async () => {
			const state = this.#bridge.read();
			if (state.paused) {
				this.#clearTransient();
				return this.#reconcilePaused(ctx);
			}
			const accounts = new Map(state.accounts.map((account) => [account.person, account]));
			await this.#revokeIssued(
				state.issued.filter((row) => !hasFactor(accounts.get(row.person), row.factor)),
				ctx,
			);
		});
	}
	removePasskey(actor: Actor, id: string, ctx: Context) {
		return this.#queue.run(async () => {
			const account = await this.#mustAccount(actor, ctx, "manage");
			if (!account.keys.some((k) => k.id === id)) bad("That passkey is no longer saved.");
			const keys = account.keys.filter((key) => key.id !== id);
			if (!account.totp && this.#usableKeys({ ...account, keys }).length === 0)
				reject(
					"Enable authenticator codes or add another passkey at a registered direct address before removing this key.",
				);
			await this.#update({ ...account, keys }, BACKGROUND_CONTEXT, account);
			await this.#revokeFactor(account, passkeyFactor(id), BACKGROUND_CONTEXT);
			return this.read(actor, BACKGROUND_CONTEXT);
		});
	}
	disableTotp(actor: Actor, ctx: Context) {
		return this.#queue.run(async () => {
			const account = await this.#mustAccount(actor, ctx, "manage");
			if (this.#usableKeys(account).length === 0)
				reject("Add a passkey at a registered direct address before turning off codes.");
			if (account.totp) {
				// Refuse before committing when the vault anchor is not ready, so the secret can still be
				// removed once the document no longer names it.
				this.#anchor();
				const { revision, secretToken } = account.totp;
				await this.#update({ ...account, totp: null }, BACKGROUND_CONTEXT, account);
				await this.#afterCommit(
					() => this.#revokeFactor(account, totpFactor(revision), BACKGROUND_CONTEXT),
					() => this.#removeSecrets([secretToken], BACKGROUND_CONTEXT),
				);
			}
			return this.read(actor, BACKGROUND_CONTEXT);
		});
	}
	endLocalSignIns(actor: Actor, ctx: Context) {
		return this.#queue.run(async () => {
			const account = await this.#mustAccount(actor, ctx, "manage");
			await this.#bridge.revokeIdentity(account.subject, BACKGROUND_CONTEXT);
			await this.#change(
				(s) => ({ ...s, issued: s.issued.filter((i) => i.person !== actor.person) }),
				BACKGROUND_CONTEXT,
			);
		});
	}
	#clearTransient() {
		// A public start or verification may be waiting outside the queue. It must not outlive a pause/resume cycle.
		this.#ceremonyGeneration++;
		this.#attempts.clear();
		this.#setups.clear();
		this.#grants.clear();
		this.#grantBySignIn.clear();
		this.#approvals.clear();
	}
	async #reconcilePaused(ctx: Context) {
		const { accounts, issued } = this.#bridge.read();
		const known = new Set(accounts.map((account) => account.person));
		const subjects = new Set(accounts.map((account) => account.subject));
		let failed = false;
		// The host may have identities or sign-ins that aren't in our credential document.
		try {
			for (const subject of await this.#bridge.subjects(ctx)) subjects.add(subject);
		} catch {
			failed = true;
		}
		for (const subject of subjects) {
			try {
				await this.#bridge.revokeIdentity(subject, ctx);
			} catch {
				failed = true;
			}
		}
		for (const row of issued) {
			if (known.has(row.person)) continue;
			try {
				await this.#bridge.revoke(row.person, row.id, ctx);
			} catch {
				failed = true;
			}
		}
		if (failed) reject("Couldn’t end every Turnstile sign-in. Turnstile is still paused; try again.");
		if (issued.length > 0) await this.#change((s) => ({ ...s, issued: [] }), ctx);
	}
	async #requireNativeOwner(actor: Actor, ctx: Context, message: string) {
		this.#configured(actor.origin);
		if (!(await this.#authority(actor, ctx)).native) reject(message);
		this.#configured(actor.origin);
	}
	endAllLocalSignIns(actor: Actor, ctx: Context) {
		return this.#queue.run(async () => {
			await this.#requireNativeOwner(actor, ctx, "Use a fresh Pi owner link to pause Turnstile.");
			if (!this.#bridge.read().paused) await this.#change((s) => ({ ...s, paused: true }), BACKGROUND_CONTEXT);
			this.#clearTransient();
			await this.#reconcilePaused(BACKGROUND_CONTEXT);
		});
	}
	resume(actor: Actor, ctx: Context) {
		return this.#queue.run(async () => {
			const message = "Use a fresh Pi owner link to resume Turnstile.";
			await this.#requireNativeOwner(actor, ctx, message);
			if (this.#bridge.read().paused) {
				await this.#reconcilePaused(BACKGROUND_CONTEXT);
				await this.#requireNativeOwner(actor, ctx, message);
				await this.#change((s) => ({ ...s, paused: false }), BACKGROUND_CONTEXT);
			}
			return this.read(actor, ctx);
		});
	}
	deletePeople(persons: readonly PersonId[], ctx: Context) {
		return this.#queue.run(async () => {
			const gone = new Set(persons);
			this.#approvals.deleteWhere((p) => gone.has(p));
			this.#grants.deleteWhere((a) => gone.has(a.person));
			this.#setups.deleteWhere((a) => gone.has(a.actor.person));
			// Do not sweep the entire vault at boot or apply; remove only known secrets belonging to
			// deleted accounts. Remove them before the document forgets their tokens: this step runs in
			// the host's sign-out job, which retries the whole step until it succeeds, so a vault that is
			// not ready or a failed removal leaves the accounts in place for the retry instead of
			// orphaning the secrets. The removed people can no longer sign in, and removal is safe to
			// repeat.
			await this.#removeSecrets(
				this.#bridge
					.read()
					.accounts.flatMap((account) =>
						gone.has(account.person) && account.totp ? [account.totp.secretToken] : [],
					),
				ctx,
			);
			const old = this.#bridge.read();
			await this.#bridge.save(
				{
					...old,
					accounts: old.accounts.filter((a) => !gone.has(a.person)),
					issued: old.issued.filter((i) => !gone.has(i.person)),
				},
				ctx,
			);
		});
	}
	#rate(browser: Browser, phase: string, label?: string) {
		return this.#rates.take([
			[`public:${phase}`, 300],
			[`peer:${phase}:${browser.peer}`, 80],
			[`browser:${phase}:${browser.id}`, phase === "code" ? 8 : 24],
			...(label ? [[`label:${label}`, 6] as const] : []),
		]);
	}
	async codeStart(browser: Browser, raw: string | undefined, ctx: Context) {
		if (!this.#config.site(browser.origin) || this.#bridge.read().paused || !this.#rate(browser, "start")) return;
		const generation = this.#ceremonyGeneration;
		const { accounts } = this.#bridge.read();
		const explicit = raw === undefined ? undefined : accountLabel(raw);
		const only = accounts[0];
		const defaultOwner =
			raw === undefined &&
			this.#config.singleOwner &&
			accounts.length === 1 &&
			only?.totp &&
			only.person === (await this.#bridge.owner(ctx))
				? only
				: undefined;
		if (!this.#publicCeremonyCurrent(generation, browser.origin)) return;
		if (raw === undefined && !defaultOwner) return { needsAccount: true };
		const account = defaultOwner || (explicit === undefined ? undefined : accounts.find((a) => a.label === explicit));
		this.#attempts.deleteWhere((a) => a.kind === "code" && a.browser === browser.id && a.origin === browser.origin);
		const entry = this.#attempts.put(
			{
				kind: "code",
				browser: browser.id,
				origin: browser.origin,
				subject: account?.subject ?? null,
				labelKey: digest(explicit ?? defaultOwner?.label ?? "invalid"),
			},
			2 * MINUTE,
		);
		return entry ? { attempt: entry.id } : undefined;
	}
	#publicCeremonyCurrent(generation: number, origin: string) {
		return generation === this.#ceremonyGeneration && !this.#bridge.read().paused && !!this.#config.site(origin);
	}
	codeVerify(browser: Browser, id: string, code: unknown, ctx: Context) {
		const generation = this.#ceremonyGeneration;
		const attempt = this.#attempts.get(
			id,
			(a) => a.kind === "code" && a.browser === browser.id && a.origin === browser.origin,
			true,
		);
		if (!attempt || attempt.kind !== "code" || !this.#rate(browser, "code", attempt.labelKey) || !validCode(code))
			return Promise.resolve(undefined);
		return this.#queue.run(async () => {
			if (!this.#publicCeremonyCurrent(generation, attempt.origin)) return;
			const account = this.#bridge.read().accounts.find((a) => a.subject === attempt.subject);
			const thing = this.#bridge.anchor();
			let seed = DUMMY,
				available = false;
			if (thing && account?.totp) {
				try {
					const bytes = await this.#bridge.get(thing, account.totp.secretToken, ctx);
					try {
						seed = decode.decode(bytes);
						available = true;
					} finally {
						bytes.fill(0);
					}
				} catch {
					/* Missing vault or seed fails closed. */
				}
			}
			const step = codeStep(seed, code, account?.totp?.step ?? -1);
			if (!available || step === undefined || !account?.totp || !this.#config.site(attempt.origin)) return;
			await this.#update({ ...account, totp: { ...account.totp, step } }, ctx, account);
			return this.#issue(account, totpFactor(account.totp.revision), attempt.origin, ctx);
		});
	}
	async passkeyStart(browser: Browser) {
		const site = this.#config.site(browser.origin);
		if (!site?.rpId || this.#bridge.read().paused || !this.#rate(browser, "start")) return;
		const generation = this.#ceremonyGeneration;
		const options = await generateAuthenticationOptions({
			rpID: site.rpId,
			userVerification: "required",
			timeout: 120_000,
		});
		if (!this.#publicCeremonyCurrent(generation, browser.origin)) return;
		const entry = this.#attempts.put(
			{ kind: "passkey", browser: browser.id, origin: browser.origin, challenge: options.challenge },
			2 * MINUTE,
		);
		return entry ? { attempt: entry.id, options } : undefined;
	}
	passkeyVerify(browser: Browser, id: string, raw: unknown, ctx: Context) {
		const generation = this.#ceremonyGeneration;
		const attempt = this.#attempts.get(
			id,
			(a) => a.kind === "passkey" && a.browser === browser.id && a.origin === browser.origin,
			true,
		);
		if (!attempt || attempt.kind !== "passkey" || !this.#rate(browser, "passkey")) return Promise.resolve(undefined);
		return this.#queue.run(async () => {
			if (!this.#publicCeremonyCurrent(generation, attempt.origin)) return;
			const keyId = credentialId(raw);
			const site = this.#config.site(attempt.origin);
			if (!keyId || !site?.rpId) return;
			const account = this.#bridge.read().accounts.find((a) => a.keys.some((k) => k.id === keyId));
			const key = account?.keys.find((k) => k.id === keyId);
			const response = raw as AuthenticationResponseJSON;
			if (!account || !key || this.#rpId(key) !== site.rpId || response.response?.userHandle !== account.subject)
				return;
			const checked = await verifyAuthenticationResponse({
				response,
				expectedOrigin: site.origin,
				expectedRPID: site.rpId,
				expectedChallenge: attempt.challenge,
				requireUserVerification: true,
				credential: { id: key.id, publicKey: Buffer.from(key.publicKey, "base64url"), counter: key.counter },
			}).catch(() => undefined);
			if (!checked?.verified || !this.#config.site(site.origin)) return;
			await this.#usedKey(account, key, site.rpId, checked.authenticationInfo.newCounter, ctx);
			return this.#issue(account, passkeyFactor(key.id), attempt.origin, ctx);
		});
	}
	async #usedKey(account: Account, key: Passkey, rpId: string, counter: number, ctx: Context) {
		await this.#update(
			{
				...account,
				keys: account.keys.map((k) => (k.id === key.id ? { ...key, rpId, counter, lastUsedAt: Date.now() } : k)),
			},
			ctx,
			account,
		);
	}
	async #issue(account: Account, factor: string, origin: string, ctx: Context) {
		if (
			!this.#config.site(origin) ||
			!canIssue(this.#bridge.read(), account, factor) ||
			(await this.#bridge.bound(account.subject, ctx)) !== account.person
		)
			return;
		const issued = await this.#bridge.complete(account.subject, ctx);
		if (!issued) return;
		try {
			if (issued.person !== account.person) throw new Error("Issued sign-in person changed");
			const rows = this.#bridge.read().issued.filter((i) => i.person === account.person);
			const expired = rows.slice(0, Math.max(0, rows.length - (MAX_SESSIONS - 1)));
			for (const row of expired) await this.#bridge.revoke(row.person, row.id, BACKGROUND_CONTEXT);
			const drop = new Set(expired.map((r) => r.id));
			const row: Issued = { person: account.person, id: issued.signIn, factor, at: Date.now() };
			if (!(await this.#bridge.exists(account.person, BACKGROUND_CONTEXT))) throw new Error("Account was removed");
			await this.#change((s) => {
				if (!this.#config.site(origin) || !canIssue(s, account, factor))
					throw new Error("Credential or origin changed during sign-in");
				return { ...s, issued: [...s.issued.filter((i) => !drop.has(i.id)), row] };
			}, BACKGROUND_CONTEXT);
			return { token: issued.token };
		} catch (error) {
			await this.#bridge.revoke(issued.person, issued.signIn, BACKGROUND_CONTEXT);
			throw error;
		}
	}
}
