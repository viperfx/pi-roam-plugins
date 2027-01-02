import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx, type PersonId, type SignInId, type ThingId } from "@earendil-works/pi-roam/v1";
import { generateSync } from "otplib";
import { accountLabel, Budget, Expiring, readConfig } from "../guards.ts";
import { type Actor, LocalAuth } from "../service.ts";
import { applySavedState, migrateCredentials, type State } from "../state.ts";

const person = (text: string) => text as PersonId;
const sid = (text: string) => text as SignInId;
const origin = "https://pi.example.test";
const second = "https://other.example.test:8443";
const ownerActor: Actor = { person: person("owner"), signIn: sid("owner-proof"), origin, displayName: "Owner" };
const sam: Actor = { person: person("person"), signIn: sid("person-proof"), origin, displayName: "Second" };

function fixture(singleOwner = false, legacyOrigin?: string) {
	const hosts = new Set(["pi.example.test", "other.example.test:8443"]);
	let data: State = { accounts: [], issued: [], paused: false, revision: 0 };
	const names = new Set([ownerActor.person, sam.person]);
	const binding = new Map<string, PersonId>();
	const secrets = new Map<string, Uint8Array>();
	const revoked = new Set<SignInId>();
	const revokedFor = new Map<SignInId, PersonId>();
	const sessions = new Map<SignInId, string>();
	const identityCalls: string[] = [];
	let failedIdentity: string | undefined;
	let failedIdentityList = false;
	let pauseWrite: (() => Promise<void>) | undefined;
	let ownerRead: (() => Promise<void>) | undefined;
	const failRemovals = new Set<string>();
	let failRevoke = false;
	let anchorMissing = false;
	let wrongPerson = false,
		changeOnIssue = false,
		changeOnRead = false;
	let seq = 0,
		fail = false,
		liveNativeOwner = true;
	const readSeeds: string[] = [];
	const bridge: ConstructorParameters<typeof LocalAuth>[0] = {
		read: () => data,
		save: async (state) => {
			if (fail && state.issued.length > data.issued.length) throw Error("storage unavailable");
			if (state.paused && !data.paused && pauseWrite) await pauseWrite();
			assert.equal(state.revision, data.revision);
			data = { ...structuredClone(state), revision: state.revision + 1 };
		},
		owner: async () => {
			const held = ownerRead;
			ownerRead = undefined;
			if (held) await held();
			return ownerActor.person;
		},
		exists: async (id) => names.has(id),
		nativeOwnerAge: async (actor) => (actor.signIn === ownerActor.signIn && liveNativeOwner ? 0 : Infinity),
		subjects: async () => {
			if (failedIdentityList) throw Error("identity listing unavailable");
			return [...binding.keys()];
		},
		bound: async (subject) => binding.get(subject) ?? null,
		bind: async (subject, id) => {
			assert(!binding.has(subject));
			binding.set(subject, id);
		},
		complete: async (subject) => {
			const id = binding.get(subject);
			if (id === undefined) return;
			if (changeOnIssue) data = { ...data, paused: true, revision: data.revision + 1 };
			const signIn = sid(`id-${++seq}`);
			sessions.set(signIn, subject);
			return { person: wrongPerson ? sam.person : id, signIn, token: `fixture-token-${seq}` };
		},
		revoke: async (id, signIn) => {
			if (failRevoke) throw Error("revocation unavailable");
			revoked.add(signIn);
			revokedFor.set(signIn, id);
			sessions.delete(signIn);
		},
		revokeIdentity: async (subject) => {
			identityCalls.push(subject);
			if (subject === failedIdentity) throw Error("revocation unavailable");
			for (const [signIn, linked] of sessions) {
				if (linked !== subject) continue;
				sessions.delete(signIn);
				revoked.add(signIn);
			}
		},
		anchor: () => (anchorMissing ? undefined : ("fixture-anchor" as ThingId)),
		put: async (_thing, bytes) => {
			const id = `seed-${++seq}`;
			secrets.set(id, Uint8Array.from(bytes));
			return id;
		},
		get: async (_thing, id) => {
			readSeeds.push(id);
			if (changeOnRead) {
				data = {
					...data,
					revision: data.revision + 1,
					accounts: data.accounts.map((a) => (a.totp?.secretToken === id ? { ...a, totp: null } : a)),
				};
			}
			const value = secrets.get(id);
			if (!value) throw Error("missing");
			return Uint8Array.from(value);
		},
		remove: async (_thing, id) => {
			if (failRemovals.has(id)) throw Error("vault unavailable");
			secrets.delete(id);
		},
	};
	const restart = () =>
		new LocalAuth(
			bridge,
			readConfig(
				{ PI_TURNSTILE_SINGLE_OWNER: singleOwner ? "1" : undefined, PI_TURNSTILE_ORIGIN: legacyOrigin },
				() => hosts,
			),
		);
	function subject(actor: Actor) {
		const account = data.accounts.find((row) => row.person === actor.person);
		assert(account);
		return account.subject;
	}
	return {
		auth: restart(),
		restart,
		identityCalls,
		sessions,
		subject,
		hostOnlySignIn: (actor: Actor, hostSubject: string, signIn: SignInId) => {
			binding.set(hostSubject, actor.person);
			sessions.set(signIn, hostSubject);
		},
		failIdentityList: (fail: boolean) => {
			failedIdentityList = fail;
		},
		failIdentity: (actor?: Actor) => {
			failedIdentity = actor && subject(actor);
		},
		holdPauseWrite: (callback: () => Promise<void>) => {
			pauseWrite = callback;
		},
		holdNextOwnerRead: (callback: () => Promise<void>) => {
			ownerRead = callback;
		},
		fixtureKey: (actor: Actor, id: string, rpId: string | null) => {
			const account = data.accounts.find((a) => a.person === actor.person);
			assert(account);
			account.keys.push({
				id,
				name: id,
				rpId,
				publicKey: "fixture-public-key",
				counter: 0,
				createdAt: 1,
				lastUsedAt: null,
			});
		},
		freshPasskeyActor: (actor: Actor, key: string) => {
			const id = sid(`id-${++seq}`);
			data.issued.push({ person: actor.person, id, factor: `key:${key}`, at: Date.now() });
			return { ...actor, signIn: id };
		},
		hosts,
		readSeeds,
		secrets,
		revoked,
		revokedFor,
		wrongPerson: () => {
			wrongPerson = true;
		},
		changeOnIssue: () => {
			changeOnIssue = true;
		},
		changeOnRead: () => {
			changeOnRead = true;
		},
		remove: (id: PersonId) => names.delete(id),
		expireOwner: () => {
			liveNativeOwner = false;
		},
		failIssuance: () => {
			fail = true;
		},
		failRemoval: (token: string) => failRemovals.add(token),
		allowRemoval: (token: string) => failRemovals.delete(token),
		failRevoke: (fail: boolean) => {
			failRevoke = fail;
		},
		loseAnchor: (missing: boolean) => {
			anchorMissing = missing;
		},
		state: () => data,
	};
}
const browser = (id: string, via = origin) => ({ id, peer: `peer-${id}`, origin: via });
const epoch = () => Math.floor(Date.now() / 1000);
const codeAt = (secret: string, when = epoch()) => generateSync({ secret, epoch: when });
async function totp(auth: LocalAuth, actor: Actor) {
	const s = await auth.beginTotp(actor, ctx);
	assert(s.uri.startsWith("otpauth://totp/"));
	await auth.finishTotp(actor, s.attempt, codeAt(s.key, epoch() - 30), ctx);
	return s.key;
}
async function attempt(auth: LocalAuth, b: ReturnType<typeof browser>, label?: string) {
	const selected = await auth.codeStart(b, label, ctx);
	assert(selected && "attempt" in selected && typeof selected.attempt === "string");
	return selected.attempt;
}

test("account labels, secure origins, expiring browser state and bounded budgets", () => {
	assert.equal(accountLabel(" Owner+Pi "), "owner+pi");
	assert.equal(accountLabel("name with spaces"), undefined);
	assert.equal(
		readConfig({ PI_TURNSTILE_ORIGIN: "http://pi.example.test" }).site("http://pi.example.test"),
		undefined,
	);
	assert.equal(
		readConfig({ PI_TURNSTILE_ORIGIN: "https://pi.example.test/other" }).site("https://pi.example.test/other"),
		undefined,
	);
	assert.equal(readConfig({ PI_TURNSTILE_ORIGIN: "https://127.0.0.1" }).site("https://127.0.0.1"), undefined);
	assert.equal(readConfig({}, () => new Set(["localhost:8211"])).site("http://localhost:8211"), undefined);
	const a = new Expiring<string>(1);
	const entry = a.put("browser A", 30, 100);
	assert(entry);
	assert.equal(
		a.get(entry.id, (b) => b === "browser B", true, 110),
		undefined,
	);
	assert.equal(
		a.get(entry.id, (b) => b === "browser A", true, 120),
		"browser A",
	);
	assert.equal(
		a.get(entry.id, () => true, true, 123),
		undefined,
	);
	const expiry = a.put("another", 10, 200);
	assert(expiry);
	assert.equal(
		a.get(expiry.id, () => true, false, 210),
		undefined,
	);
	const budget = new Budget();
	assert(budget.take([["test", 1]], 10, 1));
	assert(!budget.take([["test", 1]], 10, 5));
	assert(budget.take([["test", 1]], 10, 11));
});

test("first enrolment uses the signed-in person and assigns a unique code sign-in name", async () => {
	const { auth, state } = fixture();
	const owner = { ...ownerActor, displayName: "Álex River" };
	const other = { ...sam, displayName: "Alex River" };
	await assert.rejects(auth.beginTotp(other, ctx));
	await assert.rejects(auth.beginPasskey(other, "Other browser", ctx));
	assert.equal(state().accounts.length, 0);
	const secret = await totp(auth, owner);
	const original = state().accounts.find((a) => a.person === owner.person);
	assert.equal(original?.label, "alex-river");
	const proof = await auth.makeApproval(owner, other.person, ctx);
	await auth.approve(other, proof.code, ctx);
	await auth.beginPasskey(other, "Other browser", ctx);
	assert.equal(state().accounts.find((a) => a.person === other.person)?.label, "alex-river-2");
	assert.equal((await auth.read({ ...owner, displayName: "New name" }, ctx)).account?.label, "alex-river");
	assert.deepEqual(await auth.codeStart(browser("empty"), undefined, ctx), { needsAccount: true });
	const b = browser("owner-code");
	assert((await auth.codeVerify(b, await attempt(auth, b, "alex-river"), codeAt(secret), ctx))?.token);
	assert.equal(state().issued[0]?.person, owner.person);
});

test("the settings snapshot exposes factor names and status, not stored credential material", async () => {
	const f = fixture();
	await totp(f.auth, ownerActor);
	f.fixtureKey(ownerActor, "test-key", "pi.example.test");
	const { account } = await f.auth.read(ownerActor, ctx);
	assert(account);
	assert.deepEqual(Object.keys(account).sort(), ["keys", "label", "totp"]);
	assert.equal(account.totp, true);
	assert.deepEqual(Object.keys(account.keys[0]).sort(), ["createdAt", "id", "lastUsedAt", "name", "rpId"]);
});

test("an older native owner sign-in does not grant setup or owner controls", async () => {
	const f = fixture();
	assert.equal((await f.auth.read(ownerActor, ctx)).freshOwner, true);
	f.expireOwner();
	const stale = await f.auth.read(ownerActor, ctx);
	assert.equal(stale.freshOwner, false);
	assert.equal(stale.mayManage, false);
	await assert.rejects(f.auth.beginTotp(ownerActor, ctx));
	await assert.rejects(f.auth.makeApproval(ownerActor, sam.person, ctx));
});

test("owner approvals are person-bound and spent; default fallback only while singly eligible", async () => {
	const { auth, expireOwner } = fixture(true);
	await totp(auth, ownerActor);
	assert(await attempt(auth, browser("solo")));
	const approval = await auth.makeApproval(ownerActor, sam.person, ctx);
	await assert.rejects(auth.approve(ownerActor, approval.code, ctx));
	await auth.approve(sam, approval.code, ctx);
	await auth.beginPasskey(sam, "Second browser", ctx);
	await assert.rejects(auth.approve(sam, approval.code, ctx));
	assert.deepEqual(await auth.codeStart(browser("fresh"), undefined, ctx), { needsAccount: true });
	expireOwner();
	await assert.rejects(auth.makeApproval(ownerActor, sam.person, ctx));
});

test("unknown or different accounts cannot consume another person's OTP; one step issues at most one sign-in", async () => {
	const f = fixture();
	const r = await totp(f.auth, ownerActor);
	const approval = await f.auth.makeApproval(ownerActor, sam.person, ctx);
	await f.auth.approve(sam, approval.code, ctx);
	const s = await totp(f.auth, sam);
	assert.notEqual(r, s);
	const unknown = browser("unknown");
	assert.equal(await f.auth.codeVerify(unknown, await attempt(f.auth, unknown, "unknown"), codeAt(r), ctx), undefined);
	assert.equal(f.readSeeds.length, 0);
	const a = browser("first"),
		b = browser("second"),
		c = browser("third");
	const one = await attempt(f.auth, a, "owner"),
		two = await attempt(f.auth, b, "owner");
	assert.equal(await f.auth.codeVerify(c, one, codeAt(r), ctx), undefined);
	const results = await Promise.all([
		f.auth.codeVerify(a, one, codeAt(r), ctx),
		f.auth.codeVerify(b, two, codeAt(r), ctx),
	]);
	assert.equal(results.filter(Boolean).length, 1);
	assert.equal(new Set(f.readSeeds).size, 1);
	const who = f.state().issued[0];
	assert(who);
	assert.equal(who.person, ownerActor.person);
	const fresh = await f.auth.read({ person: ownerActor.person, signIn: who.id, origin }, ctx);
	assert(fresh.mayAddKey && !fresh.mayManage);
});

test("a non-timestamp sign-in record cannot provide fresh credential proof", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	const b = browser("first");
	assert(await f.auth.codeVerify(b, await attempt(f.auth, b), codeAt(secret), ctx));
	const record = f.state().issued[0];
	assert(record);
	Object.defineProperty(record, "at", { value: () => Date.now() });
	const status = await f.auth.read({ ...ownerActor, signIn: record.id }, ctx);
	assert.equal(status.mayAddKey, false);
	assert.equal(status.offerKey, false);
});

test("cancelled replacement preserves the previous seed; pause revokes existing local sessions", async () => {
	const f = fixture(true);
	const key = await totp(f.auth, ownerActor);
	const pending = await f.auth.beginTotp(ownerActor, ctx);
	assert.notEqual(pending.key, key);
	f.auth.cancel(ownerActor, pending.attempt);
	await assert.rejects(f.auth.finishTotp(ownerActor, pending.attempt, codeAt(pending.key), ctx));
	const a = browser("x");
	await f.auth.codeVerify(a, await attempt(f.auth, a), codeAt(key), ctx);
	const issued = f.state().issued[0];
	assert(issued);
	await f.auth.endAllLocalSignIns(ownerActor, ctx);
	assert(f.revoked.has(issued.id) && f.state().paused);
	assert.equal(await f.auth.codeStart(a, undefined, ctx), undefined);
	await f.auth.resume(ownerActor, ctx);
	assert(!f.state().paused);
});

test("pause discards transient proofs and disallows new ones until resume", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	const client = browser("pre-pause");
	const pendingCode = await attempt(f.auth, client);
	const pendingTotp = await f.auth.beginTotp(ownerActor, ctx);
	const pendingKey = await f.auth.beginPasskey(ownerActor, "Before pause", ctx);
	const grant = await f.auth.makeApproval(ownerActor, sam.person, ctx);
	assert((await f.auth.approve(sam, grant.code, ctx)).approved);
	const unspent = await f.auth.makeApproval(ownerActor, sam.person, ctx);

	await f.auth.endAllLocalSignIns(ownerActor, ctx);
	const paused = await f.auth.read(ownerActor, ctx);
	assert(paused.paused && paused.freshOwner && !paused.mayManage && !paused.mayAddKey);
	await assert.rejects(f.auth.makeApproval(ownerActor, sam.person, ctx), /paused/);
	await assert.rejects(f.auth.approve(sam, unspent.code, ctx), /paused/);
	await assert.rejects(f.auth.beginPasskey(ownerActor, "While paused", ctx), /paused/);
	await assert.rejects(f.auth.beginTotp(ownerActor, ctx), /paused/);
	assert.equal(await f.auth.passkeyStart(client), undefined);

	await f.auth.resume(ownerActor, ctx);
	assert.equal(await f.auth.codeVerify(client, pendingCode, codeAt(secret), ctx), undefined);
	assert.equal(f.readSeeds.length, 0);
	await assert.rejects(
		f.auth.finishTotp(ownerActor, pendingTotp.attempt, codeAt(pendingTotp.key), ctx),
		/Start authenticator setup again/,
	);
	await assert.rejects(
		f.auth.finishPasskey(ownerActor, pendingKey.attempt, undefined, ctx),
		/Start adding the passkey again/,
	);
	await assert.rejects(f.auth.approve(sam, unspent.code, ctx), /invalid or has expired/);
	assert(!(await f.auth.read(sam, ctx)).approved);
});

test("an interrupted emergency pause persists and retries all identities before resuming", async () => {
	const f = fixture();
	const secret = await totp(f.auth, ownerActor);
	const grant = await f.auth.makeApproval(ownerActor, sam.person, ctx);
	await f.auth.approve(sam, grant.code, ctx);
	await f.auth.beginPasskey(sam, "Second browser", ctx);
	const ownerSubject = f.subject(ownerActor);
	const samSubject = f.subject(sam);
	const client = browser("pre-pause");
	assert(await f.auth.codeVerify(client, await attempt(f.auth, client, "owner"), codeAt(secret), ctx));
	const tracked = f.state().issued[0]?.id;
	assert(tracked);
	const untracked = sid("untracked-fixture-sign-in");
	f.sessions.set(untracked, samSubject);
	const hostOnly = sid("host-only-fixture-sign-in");
	f.hostOnlySignIn(sam, "host-only-fixture-subject", hostOnly);
	f.failIdentity(ownerActor);

	await assert.rejects(f.auth.endAllLocalSignIns(ownerActor, ctx), /still paused/);
	assert.equal(f.state().paused, true);
	assert.equal(f.identityCalls.filter((subject) => subject === ownerSubject).length, 1);
	assert.equal(f.identityCalls.filter((subject) => subject === samSubject).length, 1);
	assert(f.sessions.has(tracked));
	assert(f.revoked.has(untracked) && f.revoked.has(hostOnly));
	const restarted = f.restart();
	assert.equal(await restarted.codeStart(client, "owner", ctx), undefined);
	await assert.rejects(restarted.reconcileSignIns(ctx), /still paused/);
	await assert.rejects(restarted.resume(ownerActor, ctx), /still paused/);
	assert.equal(f.state().paused, true);

	f.failIdentity();
	f.failIdentityList(true);
	await assert.rejects(restarted.resume(ownerActor, ctx), /still paused/);
	assert(f.state().paused && f.revoked.has(tracked));
	f.failIdentityList(false);
	const resumed = await restarted.resume(ownerActor, ctx);
	assert(!resumed.paused);
	assert.equal(f.identityCalls.filter((subject) => subject === ownerSubject).length, 5);
	assert.equal(f.identityCalls.filter((subject) => subject === samSubject).length, 5);
	assert.equal(f.identityCalls.filter((subject) => subject === "host-only-fixture-subject").length, 4);
	assert.equal(f.state().issued.length, 0);
	await restarted.resume(ownerActor, ctx);
	assert.equal(f.identityCalls.length, 14);
});

test("a queued verification and in-flight public start cannot cross a pause and resume", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	const client = browser("queued");
	const id = await attempt(f.auth, client);
	const ownerEntered = Promise.withResolvers<void>();
	const ownerRelease = Promise.withResolvers<void>();
	f.holdNextOwnerRead(() => {
		ownerEntered.resolve();
		return ownerRelease.promise;
	});
	const starting = f.auth.codeStart(browser("starting"), undefined, ctx);
	await ownerEntered.promise;
	const pauseEntered = Promise.withResolvers<void>();
	const pauseRelease = Promise.withResolvers<void>();
	f.holdPauseWrite(() => {
		pauseEntered.resolve();
		return pauseRelease.promise;
	});
	const pausing = f.auth.endAllLocalSignIns(ownerActor, ctx);
	await pauseEntered.promise;
	const resuming = f.auth.resume(ownerActor, ctx);
	const verification = f.auth.codeVerify(client, id, codeAt(secret), ctx);
	pauseRelease.resolve();
	await pausing;
	await resuming;
	ownerRelease.resolve();
	assert.equal(await verification, undefined);
	assert.equal(await starting, undefined);
	assert.equal(f.readSeeds.length, 0);
	assert(await f.auth.codeVerify(client, await attempt(f.auth, client), codeAt(secret), ctx));
});

test("a Pi bearer is revoked when recording its credential provenance fails", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	f.failIssuance();
	const a = browser("x");
	await assert.rejects(f.auth.codeVerify(a, await attempt(f.auth, a), codeAt(secret), ctx));
	assert.equal(f.revoked.size, 1);
	assert.equal(f.state().issued.length, 0);
});

test("if the issuer returns a different person, no bearer is returned and that person's sign-in is revoked", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	f.wrongPerson();
	const client = browser("misbound");
	await assert.rejects(f.auth.codeVerify(client, await attempt(f.auth, client), codeAt(secret), ctx));
	assert.deepEqual([...f.revokedFor.values()], [sam.person]);
	assert.equal(f.state().issued.length, 0);
});

test("pausing while a sign-in issues revokes the new bearer instead of returning it", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	f.changeOnIssue();
	const client = browser("paused");
	await assert.rejects(f.auth.codeVerify(client, await attempt(f.auth, client), codeAt(secret), ctx));
	assert.equal(f.state().paused, true);
	assert.deepEqual([...f.revokedFor.values()], [ownerActor.person]);
	assert.equal(f.state().issued.length, 0);
});

test("person removal deletes only that person's vault entries", async () => {
	const f = fixture();
	await totp(f.auth, ownerActor);
	const approval = await f.auth.makeApproval(ownerActor, sam.person, ctx);
	await f.auth.approve(sam, approval.code, ctx);
	await totp(f.auth, sam);
	const ownerEntry = f.state().accounts.find((a) => a.person === ownerActor.person)?.totp;
	assert(ownerEntry);
	await f.auth.deletePeople([sam.person], ctx);
	assert.deepEqual([...f.secrets.keys()], [ownerEntry.secretToken]);
});

test("a pending code verification cannot restore a credential removed while its secret was being read", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	const client = browser("stale");
	const id = await attempt(f.auth, client);
	f.changeOnRead();
	await assert.rejects(f.auth.codeVerify(client, id, codeAt(secret), ctx));
	assert.equal(f.state().accounts[0]?.totp, null);
	assert.equal(f.state().issued.length, 0);
});

test("addresses follow registration, with an RP ID per hostname and an exact ceremony origin", () => {
	const hosts = new Set(["pi.example.test", "other.example.test:8443", "pi.example.test:9443", "192.0.2.14"]);
	const c = readConfig({ PI_TURNSTILE_ORIGIN: origin }, () => hosts);
	assert.equal(c.site(origin)?.rpId, "pi.example.test");
	assert.equal(c.site(second)?.rpId, "other.example.test");
	assert.equal(c.site("https://pi.example.test:9443")?.rpId, "pi.example.test");
	assert.equal(c.site("https://192.0.2.14")?.rpId, null);
	assert.equal(c.site("https://other.example.test"), undefined);
	assert.equal(c.site("http://pi.example.test"), undefined);
	hosts.delete("pi.example.test");
	assert.equal(c.legacyRpId, "pi.example.test");
	assert.equal(c.site(origin), undefined);
	hosts.add("new.example.test");
	assert.equal(c.site("https://new.example.test")?.rpId, "new.example.test");
});

test("approval and emergency controls require the configured exact origin", async () => {
	const f = fixture();
	const unlisted = "https://pi.example.test:8443";
	const unlistedOwner = { ...ownerActor, origin: unlisted };
	const unlistedSam = { ...sam, origin: unlisted };
	const grant = await f.auth.makeApproval(ownerActor, sam.person, ctx);
	await assert.rejects(f.auth.approve(unlistedSam, grant.code, ctx), /registered direct address/);
	assert((await f.auth.approve(sam, grant.code, ctx)).approved);
	assert(!(await f.auth.read(unlistedSam, ctx)).approved);
	await assert.rejects(f.auth.endAllLocalSignIns(unlistedOwner, ctx), /registered direct address/);
	assert(!f.state().paused);
	await f.auth.endAllLocalSignIns(ownerActor, ctx);
	await assert.rejects(f.auth.resume(unlistedOwner, ctx), /registered direct address/);
	assert(f.state().paused);
	assert(!(await f.auth.resume({ ...ownerActor, origin: second }, ctx)).paused);
});

test("renaming a key requires fresh management proof and the configured exact origin", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	const client = browser("renaming");
	assert(await f.auth.codeVerify(client, await attempt(f.auth, client), codeAt(secret), ctx));
	const codeActor = { ...ownerActor, signIn: f.state().issued[0].id };
	f.fixtureKey(ownerActor, "old", "pi.example.test");
	await assert.rejects(f.auth.renamePasskey(codeActor, "old", "New name", ctx), /Sign in again/);
	await assert.rejects(
		f.auth.renamePasskey({ ...ownerActor, origin: "https://other.example.test" }, "old", "New name", ctx),
		/registered direct address/,
	);
	const changed = await f.auth.renamePasskey(ownerActor, "old", "New name", ctx);
	assert.equal(changed.account?.keys[0]?.name, "New name");
});

test("the last-factor check ignores unknown and retired RPs but accepts another registered host", async () => {
	const f = fixture();
	await totp(f.auth, ownerActor);
	f.fixtureKey(ownerActor, "retired", "retired.example.test");
	f.fixtureKey(ownerActor, "unscoped", null);
	await assert.rejects(f.auth.disableTotp(ownerActor, ctx), /Add a passkey at a registered direct address/);
	assert(f.state().accounts[0].totp);
	f.fixtureKey(ownerActor, "second-host", "other.example.test");
	await f.auth.disableTotp(ownerActor, ctx);
	assert.equal(f.state().accounts[0].totp, null);
	await assert.rejects(
		f.auth.removePasskey(ownerActor, "second-host", ctx),
		/Enable authenticator codes or add another passkey/,
	);
	f.fixtureKey(ownerActor, "first-host", "pi.example.test");
	f.hosts.delete("other.example.test:8443");
	await assert.rejects(
		f.auth.removePasskey(ownerActor, "first-host", ctx),
		/Enable authenticator codes or add another passkey/,
	);
	await f.auth.removePasskey(ownerActor, "second-host", ctx);
});

test("fresh codes permit bootstrap only without usable keys, including when a host appears during setup", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	const client = browser("bootstrap");
	assert(await f.auth.codeVerify(client, await attempt(f.auth, client), codeAt(secret), ctx));
	const codeActor = { ...ownerActor, signIn: f.state().issued[0].id };
	f.hosts.delete("other.example.test:8443");
	f.fixtureKey(ownerActor, "dormant", "other.example.test");
	const before = await f.auth.read(codeActor, ctx);
	assert(before.mayAddKey && before.offerKey && !before.mayManage);
	const pending = await f.auth.beginPasskey(codeActor, "New device", ctx);

	f.hosts.add("other.example.test:8443");
	const after = await f.auth.read(codeActor, ctx);
	assert(!after.mayAddKey && !after.offerKey && !after.mayManage);
	await assert.rejects(f.auth.beginPasskey(codeActor, "New device", ctx), /Sign in with a passkey/);
	await assert.rejects(f.auth.finishPasskey(codeActor, pending.attempt, undefined, ctx), /Sign in with a passkey/);
	const passkeyActor = f.freshPasskeyActor(ownerActor, "dormant");
	assert(await f.auth.beginPasskey(passkeyActor, "New device", ctx));
	assert(await f.auth.beginPasskey(ownerActor, "New device", ctx));
	await f.auth.approve(codeActor, (await f.auth.makeApproval(ownerActor, ownerActor.person, ctx)).code, ctx);
	assert(await f.auth.beginPasskey(codeActor, "New device", ctx));
});

test("code challenges cannot move between registered origins and address removal cancels proof", async () => {
	const f = fixture(true);
	const secret = await totp(f.auth, ownerActor);
	const one = browser("same-fixture-id"),
		two = browser("same-fixture-id", second);
	const id = await attempt(f.auth, one);
	assert.equal(await f.auth.codeVerify(two, id, codeAt(secret), ctx), undefined);
	f.hosts.delete("pi.example.test");
	assert.equal(await f.auth.codeVerify(one, id, codeAt(secret), ctx), undefined);
	assert.equal(await f.auth.passkeyStart(one), undefined);
	assert.equal((await f.auth.read(ownerActor, ctx)).origin, null);
	await assert.rejects(f.auth.beginPasskey(ownerActor, "not allowed here", ctx));
	const good = await attempt(f.auth, two);
	assert(await f.auth.codeVerify(two, good, codeAt(secret), ctx));
});

test("v1 credentials migrate without assigning a relying party from the current browser", () => {
	const saved = {
		accounts: [
			{
				person: ownerActor.person,
				subject: "legacy-subject",
				label: "owner",
				totp: { revision: "seed-v1", secretToken: "vault-ref", step: 123 },
				keys: [
					{ id: "key-one", name: "Old key", publicKey: "fixture-key", counter: 4, createdAt: 1, lastUsedAt: 2 },
				],
			},
		],
		issued: [{ person: ownerActor.person, id: sid("legacy-session"), factor: "key:key-one", at: 10 }],
		paused: false,
		revision: 7,
	};
	const migrated = migrateCredentials(saved, 1);
	assert.equal(migrated.accounts[0].keys[0].rpId, null);
	assert.deepEqual(migrated.accounts[0].totp, saved.accounts[0].totp);
	assert.deepEqual(migrated.issued, saved.issued);
	assert.equal(migrated.revision, 7);
	assert.throws(() => migrateCredentials(saved, 3));
});

test("v1 migration copies known fields exactly and fails closed on unknown, missing or wrong-typed fields", () => {
	const account = {
		person: ownerActor.person,
		subject: "legacy-subject",
		label: "owner",
		totp: { revision: "seed-v1", secretToken: "vault-ref", step: 123 },
		keys: [{ id: "key-one", name: "Old key", publicKey: "fixture-key", counter: 4, createdAt: 1, lastUsedAt: null }],
	};
	const issued = { person: ownerActor.person, id: sid("legacy-session"), factor: "totp:seed-v1", at: 10 };
	const saved = { accounts: [account], issued: [issued], paused: true, revision: 7 };
	assert.deepEqual(migrateCredentials(saved, 1), {
		accounts: [{ ...account, keys: [{ ...account.keys[0], rpId: null }] }],
		issued: [issued],
		paused: true,
		revision: 7,
	});
	const broken: unknown[] = [
		null,
		[],
		// An unknown field may carry meaning (a disabled key, a revoked enrolment): never drop it silently.
		{ ...saved, futureField: { anything: true } },
		{ ...saved, accounts: [{ ...account, pilotNote: "older pilot build" }] },
		{ ...saved, accounts: [{ ...account, totp: { ...account.totp, digits: 6 } }] },
		{ ...saved, accounts: [{ ...account, keys: [{ ...account.keys[0], disabled: true }] }] },
		{ ...saved, accounts: [{ ...account, keys: [{ ...account.keys[0], rpId: "pi.example.test" }] }] },
		{ ...saved, issued: [{ ...issued, via: "pilot" }] },
		{ ...saved, paused: "yes" },
		{ ...saved, revision: 1.5 },
		{ accounts: [], issued: [], paused: false },
		{ ...saved, accounts: [{ ...account, subject: undefined }] },
		{ ...saved, accounts: [{ ...account, totp: { revision: "seed-v1", step: 1 } }] },
		{ ...saved, accounts: [{ ...account, keys: [{ id: "key-one" }] }] },
		{ ...saved, issued: [{ person: ownerActor.person, factor: "key:key-one", at: 10 }] },
	];
	for (const value of broken) assert.throws(() => migrateCredentials(value, 1), /Unrecognised/);
	assert.throws(() => migrateCredentials(saved, 0), /Unrecognised/);
	assert.throws(() => migrateCredentials(saved, 2), /Unrecognised/);
});

test("saving copies every field of the state and refuses a state the schema does not declare", () => {
	const key = {
		id: "key",
		name: "Key",
		publicKey: "fixture",
		counter: 0,
		createdAt: 1,
		lastUsedAt: null,
		rpId: "pi.example.test",
	};
	const account = { person: ownerActor.person, subject: "subject", label: "owner", totp: null, keys: [key] };
	const draft: State = { accounts: [], issued: [], paused: false, revision: 3 };
	const state: State = { accounts: [account], issued: [], paused: true, revision: 3 };
	applySavedState(draft, state);
	assert.deepEqual(draft, { ...state, revision: 4 });
	assert.notEqual(draft.accounts, state.accounts);
	assert.throws(() => applySavedState(draft, state), /changed; retry/);
	// Chord does not check the schema on commit, so the save path does: nothing undeclared is written.
	const invalid: unknown[] = [
		{ ...state, revision: 4, futureField: "unknown" },
		{ ...state, revision: 4, paused: "yes" },
		{ ...state, revision: 4, accounts: [{ ...account, keys: [{ ...key, disabled: true }] }] },
		{ accounts: [], issued: [], revision: 4 },
	];
	for (const value of invalid) assert.throws(() => applySavedState(draft, value as State), /Invalid Turnstile/);
	assert.deepEqual(draft, { ...state, revision: 4 });
});

// A software authenticator for one ES256 passkey: enough to drive passkeyVerify end to end.
function softKey() {
	const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const jwk = pair.publicKey.export({ format: "jwk" });
	const x = Buffer.from(String(jwk.x), "base64url");
	const y = Buffer.from(String(jwk.y), "base64url");
	// COSE_Key {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
	const cose = Buffer.concat([
		Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
		x,
		Buffer.from([0x22, 0x58, 0x20]),
		y,
	]);
	return {
		publicKey: cose.toString("base64url"),
		assert(id: string, rpId: string, at: string, challenge: string, userHandle: string, counter: number) {
			const clientData = Buffer.from(
				JSON.stringify({ type: "webauthn.get", challenge, origin: at, crossOrigin: false }),
			);
			const count = Buffer.alloc(4);
			count.writeUInt32BE(counter);
			const authData = Buffer.concat([createHash("sha256").update(rpId).digest(), Buffer.from([0x05]), count]);
			const signature = sign(
				"sha256",
				Buffer.concat([authData, createHash("sha256").update(clientData).digest()]),
				pair.privateKey,
			);
			return {
				id,
				rawId: id,
				type: "public-key",
				clientExtensionResults: {},
				response: {
					clientDataJSON: clientData.toString("base64url"),
					authenticatorData: authData.toString("base64url"),
					signature: signature.toString("base64url"),
					userHandle,
				},
			};
		},
	};
}

test("a legacy key that has not proved its relying party cannot satisfy the last-factor guards", async () => {
	// PI_TURNSTILE_ORIGIN names this host, so the legacy key could sign in here and adopt it,
	// but until it does, it must not be the reason codes or the proven key may be removed.
	const f = fixture(false, origin);
	await totp(f.auth, ownerActor);
	f.fixtureKey(ownerActor, "legacy", null);
	await assert.rejects(f.auth.disableTotp(ownerActor, ctx), /Add a passkey at a registered direct address/);
	assert(f.state().accounts[0].totp);
	f.fixtureKey(ownerActor, "proven", "pi.example.test");
	await f.auth.disableTotp(ownerActor, ctx);
	assert.equal(f.state().accounts[0].totp, null);
	await assert.rejects(f.auth.removePasskey(ownerActor, "proven", ctx), /Enable authenticator codes/);
	// The unproven legacy key can still be removed while the proven key remains.
	await f.auth.removePasskey(ownerActor, "legacy", ctx);
	assert.deepEqual(
		f.state().accounts[0].keys.map((key) => key.id),
		["proven"],
	);
});

test("a legacy key adopts its relying party on its first sign-in and then counts as a usable factor", async () => {
	const f = fixture(false, origin);
	await totp(f.auth, ownerActor);
	const key = softKey();
	f.fixtureKey(ownerActor, "bGVnYWN5", null);
	f.state().accounts[0].keys[0].publicKey = key.publicKey;
	await assert.rejects(f.auth.disableTotp(ownerActor, ctx), /Add a passkey at a registered direct address/);

	const client = browser("legacy-key");
	const started = await f.auth.passkeyStart(client);
	assert(started);
	const response = key.assert(
		"bGVnYWN5",
		"pi.example.test",
		origin,
		started.options.challenge,
		f.state().accounts[0].subject,
		1,
	);
	assert(await f.auth.passkeyVerify(client, started.attempt, response, ctx));
	const adopted = f.state().accounts[0].keys[0];
	assert.equal(adopted.rpId, "pi.example.test");
	assert.equal(adopted.counter, 1);
	assert.equal(f.state().issued.at(-1)?.factor, "key:bGVnYWN5");
	// Now proved at this host, the key satisfies the guard and codes can be turned off.
	await f.auth.disableTotp(ownerActor, ctx);
	assert.equal(f.state().accounts[0].totp, null);
});

test("a legacy key does not adopt a host other than PI_TURNSTILE_ORIGIN", async () => {
	const f = fixture(false, origin);
	await totp(f.auth, ownerActor);
	const key = softKey();
	f.fixtureKey(ownerActor, "bGVnYWN5", null);
	f.state().accounts[0].keys[0].publicKey = key.publicKey;
	const client = browser("legacy-elsewhere", second);
	const started = await f.auth.passkeyStart(client);
	assert(started);
	const response = key.assert(
		"bGVnYWN5",
		"other.example.test",
		second,
		started.options.challenge,
		f.state().accounts[0].subject,
		1,
	);
	assert.equal(await f.auth.passkeyVerify(client, started.attempt, response, ctx), undefined);
	assert.equal(f.state().accounts[0].keys[0].rpId, null);
});

test("a fresh code sign-in cannot add a passkey while a legacy key can still sign in at its host", async () => {
	for (const legacyOrigin of [origin, undefined]) {
		const f = fixture(true, legacyOrigin);
		const secret = await totp(f.auth, ownerActor);
		f.fixtureKey(ownerActor, "legacy", null);
		const client = browser(`legacy-${legacyOrigin ?? "none"}`);
		assert(await f.auth.codeVerify(client, await attempt(f.auth, client), codeAt(secret), ctx));
		const codeActor = { ...ownerActor, signIn: f.state().issued[0].id };
		const view = await f.auth.read(codeActor, ctx);
		assert(!view.mayManage);
		if (legacyOrigin) {
			// The legacy key works here: the person signs in with it before adding another.
			assert(!view.mayAddKey && !view.offerKey);
			await assert.rejects(f.auth.beginPasskey(codeActor, "New device", ctx), /Sign in with a passkey/);
		} else {
			// Without PI_TURNSTILE_ORIGIN the legacy key cannot sign in anywhere, so codes may bootstrap.
			assert(view.mayAddKey && view.offerKey);
			assert(await f.auth.beginPasskey(codeActor, "New device", ctx));
		}
		await assert.rejects(f.auth.removePasskey(codeActor, "legacy", ctx), /Sign in again/);
	}
});

test("replacing or turning off codes removes the old secret even when ending its sessions fails", async () => {
	const f = fixture(true);
	const first = await totp(f.auth, ownerActor);
	const client = browser("revoke-failure");
	assert(await f.auth.codeVerify(client, await attempt(f.auth, client), codeAt(first), ctx));
	const oldToken = f.state().accounts[0].totp?.secretToken as string;
	f.failRevoke(true);
	const setup = await f.auth.beginTotp(ownerActor, ctx);
	await assert.rejects(
		f.auth.finishTotp(ownerActor, setup.attempt, codeAt(setup.key, epoch() - 30), ctx),
		/revocation unavailable/,
	);
	const replaced = f.state().accounts[0].totp;
	assert(replaced && replaced.secretToken !== oldToken);
	assert.deepEqual([...f.secrets.keys()], [replaced.secretToken]);

	f.failRevoke(false);
	const again = browser("revoke-failure-2");
	assert(await f.auth.codeVerify(again, await attempt(f.auth, again), codeAt(setup.key), ctx));
	f.fixtureKey(ownerActor, "proven", "pi.example.test");
	f.failRevoke(true);
	await assert.rejects(f.auth.disableTotp(ownerActor, ctx), /revocation unavailable/);
	assert.equal(f.state().accounts[0].totp, null);
	assert.equal(f.secrets.size, 0);
	// Sessions of the removed factor are ended when sign-ins reconcile.
	f.failRevoke(false);
	await f.auth.reconcileSignIns(ctx);
	assert.equal(
		f.state().issued.some((row) => row.factor.startsWith("totp:")),
		false,
	);
	assert.equal(f.sessions.size, 0);
});

test("deleting people removes every secret before forgetting the accounts, so a retry finishes the job", async () => {
	const f = fixture();
	await totp(f.auth, ownerActor);
	const approval = await f.auth.makeApproval(ownerActor, sam.person, ctx);
	await f.auth.approve(sam, approval.code, ctx);
	await totp(f.auth, sam);
	const tokens = f.state().accounts.map((a) => a.totp?.secretToken as string);
	assert(tokens.every(Boolean));
	f.failRemoval(tokens[0]);
	const people = [ownerActor.person, sam.person];
	await assert.rejects(f.auth.deletePeople(people, ctx), /Could not remove 1 authenticator/);
	// Every removal was attempted, and the accounts still name the secret that failed.
	assert.deepEqual([...f.secrets.keys()], [tokens[0]]);
	assert.equal(f.state().accounts.length, 2);
	// The host's sign-out job retries the whole step: removal is safe to repeat, then the accounts go.
	f.allowRemoval(tokens[0]);
	await f.auth.deletePeople(people, ctx);
	assert.equal(f.secrets.size, 0);
	assert.equal(f.state().accounts.length, 0);
});

test("deleting people waits for the vault anchor instead of orphaning the secrets", async () => {
	const f = fixture();
	await totp(f.auth, ownerActor);
	f.loseAnchor(true);
	await assert.rejects(f.auth.deletePeople([ownerActor.person], ctx), /storage is not ready/);
	assert.equal(f.state().accounts.length, 1);
	assert.equal(f.secrets.size, 1);
	f.loseAnchor(false);
	await f.auth.deletePeople([ownerActor.person], ctx);
	assert.equal(f.state().accounts.length, 0);
	assert.equal(f.secrets.size, 0);
});

test("deleting people with no authenticator secrets does not need the vault anchor", async () => {
	const f = fixture();
	await totp(f.auth, ownerActor);
	f.fixtureKey(ownerActor, "proven", "pi.example.test");
	await f.auth.disableTotp(ownerActor, ctx);
	assert.equal(f.secrets.size, 0);
	f.loseAnchor(true);
	await f.auth.deletePeople([ownerActor.person], ctx);
	assert.equal(f.state().accounts.length, 0);
});
