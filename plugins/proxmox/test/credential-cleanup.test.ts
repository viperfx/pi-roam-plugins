import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	type HostError,
	openStore,
	type PiRoamPrincipal,
	plugin,
	Server,
	sqliteBackend,
	type ThingId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	type CredentialRecord,
	planCredentialRetirement,
	serveCredentialCleanup,
} from "../../../shared/saved-connection/credential-cleanup.server.ts";
import { createSavedConnectionGate } from "../../../shared/saved-connection/guard.server.ts";

const thing = "6372099a-a0db-49af-be80-49bddb120ea3" as ThingId;
const original = {
	baseUrl: "https://cluster.lan",
	connectionRevision: "original generation",
	credentialWriteFence: null,
	secretToken: "previous",
};
const expected = {
	connectionRevision: original.connectionRevision,
	credentialWriteFence: original.credentialWriteFence,
	previous: original.secretToken,
};

it("selects only exact losing handles and fences an edit with no committed outcome", () => {
	const args = { ...expected, candidate: "new" };
	assert.deepEqual(planCredentialRetirement(original, args), { closeEdit: true, remove: ["new"] });
	assert.deepEqual(planCredentialRetirement({ ...original, credentialWriteFence: "closed" }, args), {
		closeEdit: false,
		remove: ["new"],
	});
	assert.deepEqual(
		planCredentialRetirement({ ...original, connectionRevision: "replaced", secretToken: "new" }, args),
		{ closeEdit: false, remove: ["previous"] },
	);
	assert.deepEqual(planCredentialRetirement(original, { ...args, candidate: null }), { closeEdit: true, remove: [] });
});

async function mockVault() {
	const dir = await mkdtemp(join(tmpdir(), "saved-credential-cleanup-"));
	const owner = plugin("rcarmo.cleanupfixture");
	const registered: HostError[] = [];
	let host: ReturnType<typeof createHost<PiRoamPrincipal>> | undefined;
	let store: Awaited<ReturnType<typeof openStore>> | undefined;
	let maintenance: ReturnType<typeof serveCredentialCleanup>;
	let gate: ReturnType<typeof createSavedConnectionGate<ThingId, CredentialRecord>>;
	const removed: string[] = [];
	const vault = new Set(["previous", "unrelated"]);
	const claimed = Promise.withResolvers<void>();
	const firstRemoval = Promise.withResolvers<void>();
	const recovered = Promise.withResolvers<void>();
	const mock = {
		current: { ...original } as CredentialRecord,
		unavailable: false,
		failRemovalOnce: false,
		onPut: () => {},
	};
	const close = async () => {
		await host?.close(context);
		await store?.close(context);
		host = undefined;
		store = undefined;
	};
	const start = async () => {
		store = await openStore(sqliteBackend(await openNodeSqliteDatabase(join(dir, "store.sqlite"))), context);
		host = createHost<PiRoamPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			store,
			onError: (error) => registered.push(error),
		});
		gate = createSavedConnectionGate<ThingId, CredentialRecord>(
			() => true,
			() => new Error("changed"),
		);
		const unexpected = async () => {
			throw new Error("Unexpected vault method");
		};
		const load = await host.load(
			[
				{
					name: "vault-standin",
					facet: defineFacet((loaded) => {
						loaded.serve(Secrets, () => ({
							put: async () => {
								vault.add("new");
								mock.onPut();
								return "new";
							},
							remove: async ({ thing: actual, token }) => {
								assert.equal(actual, thing);
								removed.push(token);
								firstRemoval.resolve();
								if (mock.failRemovalOnce) {
									mock.failRemovalOnce = false;
									throw new Error("Vault temporarily unavailable");
								}
								vault.delete(token);
								recovered.resolve();
								return null;
							},
							get: unexpected,
							replace: unexpected,
							keepOnly: unexpected,
							seal: unexpected,
							unseal: unexpected,
							stageRecoveryKey: unexpected,
							unstageRecoveryKey: unexpected,
						}));
					}),
				},
				{
					name: "cleanup-fixture",
					facet: defineFacet((loaded) => {
						maintenance = serveCredentialCleanup<CredentialRecord>(
							loaded,
							owner,
							() => ({
								update: async (change) => {
									claimed.resolve();
									if (mock.unavailable) throw new Error("Record temporarily unreadable");
									mock.current = change(mock.current);
									return null;
								},
							}),
							gate.edit,
							(secrets, thing, value, ctx) => secrets.put({ thing, value }, ctx),
						);
					}),
				},
			],
			context,
		);
		assert.deepEqual(load.failed, []);
	};
	return {
		start,
		close,
		async dispose() {
			await close();
			await rm(dir, { recursive: true, force: true });
		},
		mock,
		vault,
		removed,
		registered,
		claimed: claimed.promise,
		firstRemoval: firstRemoval.promise,
		recovered: recovered.promise,
		async edit<T>(
			signal: AbortSignal | undefined,
			fn: (prepare: (raw?: Uint8Array) => Promise<string | null>) => Promise<T>,
		) {
			const scoped = signal === undefined ? context : withAbortSignal(signal, context);
			const owningHost = host;
			assert.ok(owningHost);
			return owningHost.root(
				async () =>
					gate.edit(thing, signal, () =>
						fn((raw) =>
							owningHost.root(async (ownerCtx) => {
								const ref = await ownerCtx.get(maintenance, {});
								return ref.prepare({ thing, ...expected, raw }, ownerCtx);
							}, context),
						),
					),
				scoped,
			);
		},
	};
}

it(
	"reconciles an uncommitted candidate on restart without a new edit or a readable record at first",
	{ timeout: 10_000 },
	async () => {
		const fixture = await mockVault();
		try {
			await fixture.start();
			fixture.mock.unavailable = true;
			const cancelled = new AbortController();
			fixture.mock.onPut = () => cancelled.abort(new Error("Caller left during the vault write"));
			const persisted = Promise.withResolvers<void>();
			await assert.rejects(
				fixture.edit(cancelled.signal, async (prepare) => {
					assert.equal(await prepare(new Uint8Array([1, 2, 3])), "new");
					persisted.resolve();
					cancelled.signal.throwIfAborted();
				}),
				/Caller left during the vault write/,
			);
			await persisted.promise;
			await fixture.claimed;
			assert.deepEqual(fixture.removed, []);
			await fixture.close();

			fixture.mock.unavailable = false;
			await fixture.start();
			await fixture.recovered;
			assert.equal(fixture.mock.current.secretToken, "previous");
			assert.notEqual(fixture.mock.current.credentialWriteFence, null);
			assert.deepEqual(fixture.removed, ["new"]);
			assert.deepEqual([...fixture.vault], ["previous", "unrelated"]);
			assert.deepEqual(fixture.registered, []);
		} finally {
			await fixture.dispose();
		}
	},
);

it(
	"acknowledges replacement before retrying cleanup without removing the new winner",
	{ timeout: 10_000 },
	async () => {
		const fixture = await mockVault();
		try {
			await fixture.start();
			fixture.mock.failRemovalOnce = true;
			const committed = await fixture.edit(undefined, async (prepare) => {
				const token = await prepare(new Uint8Array([1]));
				fixture.mock.current = { ...original, connectionRevision: "new generation", secretToken: token };
				return "committed";
			});
			assert.equal(committed, "committed");
			await fixture.firstRemoval;
			assert.equal(fixture.mock.current.secretToken, "new");
			await fixture.recovered;
			assert.deepEqual(fixture.removed, ["previous", "previous"]);
			assert.deepEqual([...fixture.vault], ["unrelated", "new"]);
			assert.deepEqual(fixture.registered, []);
		} finally {
			await fixture.dispose();
		}
	},
);
