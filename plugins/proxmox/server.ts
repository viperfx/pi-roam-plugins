// Server facet for `rcarmo.proxmox`:
// - Contributes non-secret personal preferences (`ProxmoxPanePreference`, `ProxmoxDefaultTimeframePreference`).
// - Serves `ProxmoxDraft` (signed-in people only) for staging one-time API token handles and pre-make Test Connection.
// - Serves `ClusterKind` (`rcarmo.proxmox.cluster`) storing encrypted API tokens in `pi.secrets` (`Secrets.put` /
//   `withSecret` / `Secrets.keepOnly`) so tokens appear in Vault settings, migrate automatically across vaults,
//   are purged on cluster deletion, and never enter worker memory or browser responses.

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	allow,
	arr,
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	type Ctx,
	callerKeyOf,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	invalid,
	nul,
	obj,
	type PiRoamPrincipal,
	PluginError,
	type Reference,
	type Static,
	str,
	type ThingId,
	union,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { OwnerAccess, ServerRuntime, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { serveCredentialCleanup } from "../../shared/saved-connection/credential-cleanup.server.ts";
import { createSavedConnectionGate, type SavedConnectionGuard } from "../../shared/saved-connection/guard.server.ts";
import { assertConnectionScope, publicConnectionStamp } from "../../shared/saved-connection/preferences.server.ts";
import type { ConnectionMatch } from "../../shared/saved-connection/preferences.ts";
import {
	assertPublicProxmoxHost,
	DraftProbePolicyError,
	executeProxmoxRequestCall,
	fetchProxmoxClusterOverview,
	type ProxmoxAuthConfig,
	probeProxmoxConnection,
	runProxmoxWorkflow,
} from "./client.ts";
import {
	type ClusterId,
	ClusterKind,
	EMPTY_PROXMOX_HEALTH_STATUS,
	extractProxmoxHostLabel,
	extractProxmoxOrigin,
	messages,
	normalizeProxmoxBaseUrl,
	type ProxmoxClusterConfig,
	type ProxmoxClusterOverview,
	type ProxmoxClusterSummary,
	type ProxmoxConnectionTestResult,
	ProxmoxDashboardPreference,
	ProxmoxDefaultTimeframePreference,
	ProxmoxDraft,
	type ProxmoxHealthStatus,
	ProxmoxHealthStatusSchema,
	ProxmoxPanePreference,
	type SetProxmoxConnection,
	validateProxmoxTokenId,
} from "./contract.ts";
import { connectGuestConsole, consoleUnavailable, createGuestConsoles } from "./guest-console.server.ts";
import { advanceGuestEpoch, GuestEpoch } from "./guest-lifecycle.ts";
import { serveGuestMachines } from "./guest-machine.server.ts";
import { checkGuestReadinessAuthority, readGuestReadinessRegistration } from "./guest-readiness.server.ts";
import { createMachineLinkReviews, MachineLinkSchema, machineLinkMethods } from "./machine-links.server.ts";
import { retainOverview } from "./overview-cache.ts";
import { proxmoxPlugin } from "./plugin.ts";
import { ProxmoxSecretStaging } from "./staging.ts";

const StoredClusterRecordSchema = obj({
	connectionRevision: union([str(), nul()]),
	credentialWriteFence: union([str(), nul()]),
	baseUrl: str(),
	origin: str(),
	tokenId: str(),
	secretToken: union([str(), nul()]),
	tokenHint: union([str(), nul()]),
	allowInsecureTls: bool(),
	readOnly: bool(),
	allowDestructive: bool(),
	status: ProxmoxHealthStatusSchema,
	machineLinks: arr(MachineLinkSchema, { max: 256 }),
	// Keep the generation even after forgetting the last link, so a stale review of an empty slot cannot recreate it.
	machineLinksGeneration: union([str({ min: 36, max: 36 }), nul()]),
});
type StoredClusterRecord = Static<typeof StoredClusterRecordSchema>;

const EMPTY_STORED_CLUSTER: StoredClusterRecord = {
	connectionRevision: null,
	credentialWriteFence: null,
	baseUrl: "",
	origin: "",
	tokenId: "",
	secretToken: null,
	tokenHint: null,
	allowInsecureTls: false,
	readOnly: true,
	allowDestructive: false,
	status: EMPTY_PROXMOX_HEALTH_STATUS,
	machineLinks: [],
	machineLinksGeneration: null,
};

const ClusterRecord = proxmoxPlugin.thingValue(ClusterKind, "record", {
	version: 5,
	schema: StoredClusterRecordSchema,
	empty: EMPTY_STORED_CLUSTER,
	migrate: migrateClusterRecord,
});

export function migrateClusterRecord(
	old: import("@earendil-works/pi-roam/v1").JsonValue,
	from: number,
): StoredClusterRecord {
	const { pendingSealed: _pending, ...stored } = old as Omit<StoredClusterRecord, "machineLinksGeneration"> & {
		readonly pendingSealed?: unknown;
	};
	// No outbound operation can turn an old pre-make seal into a saved credential. Preserve the v3
	// cleanup fence and any v4 associations; the new CAS generation changes on the first write.
	return {
		...stored,
		connectionRevision: stored.connectionRevision ?? null,
		credentialWriteFence: from >= 3 ? (stored.credentialWriteFence ?? null) : null,
		machineLinks: from >= 4 ? stored.machineLinks : [],
		machineLinksGeneration: null,
	};
}

const OVERVIEW_CACHE_TTL_MS = 5_000;

function sameConnection(left: StoredClusterRecord, right: StoredClusterRecord): boolean {
	return (
		left.connectionRevision === right.connectionRevision &&
		left.baseUrl === right.baseUrl &&
		left.secretToken === right.secretToken &&
		left.tokenId === right.tokenId &&
		left.allowInsecureTls === right.allowInsecureTls &&
		left.readOnly === right.readOnly &&
		left.allowDestructive === right.allowDestructive
	);
}

function hasStoredCredential(stored: StoredClusterRecord): boolean {
	return stored.secretToken !== null;
}

function changedConnection() {
	return invalid("args", "Proxmox cluster credentials or safety settings changed; retry the operation.");
}

function draftPolicyRefusal(startedAt: number): ProxmoxConnectionTestResult {
	const checkedAt = Date.now();
	return {
		ok: false,
		checkedAt,
		latencyMs: Math.max(0, checkedAt - startedAt),
		pveVersion: null,
		release: null,
		clusterName: null,
		quorum: null,
		nodeCount: 0,
		guestCount: 0,
		error: "Before saving, Proxmox can only test public hosts. Choose Save anyway, then use Test connection in Settings.",
	};
}

function toClusterSummary(stored: StoredClusterRecord): ProxmoxClusterSummary {
	const tokenConfigured = hasStoredCredential(stored);
	return {
		baseUrlHost: stored.baseUrl ? extractProxmoxHostLabel(stored.baseUrl) : "",
		tokenId: stored.tokenId,
		tokenConfigured,
		tokenHint: tokenConfigured ? stored.tokenHint : null,
		allowInsecureTls: stored.allowInsecureTls,
		readOnly: stored.readOnly,
		allowDestructive: stored.allowDestructive,
		status: tokenConfigured ? stored.status : EMPTY_PROXMOX_HEALTH_STATUS,
	};
}

function toClusterConfig(stored: StoredClusterRecord): ProxmoxClusterConfig {
	const tokenConfigured = hasStoredCredential(stored);
	return {
		baseUrl: stored.baseUrl,
		origin: stored.origin,
		tokenId: stored.tokenId,
		tokenConfigured,
		tokenHint: tokenConfigured ? stored.tokenHint : null,
		allowInsecureTls: stored.allowInsecureTls,
		readOnly: stored.readOnly,
		allowDestructive: stored.allowDestructive,
	};
}

async function putSecretWithRetry(
	secrets: Reference<typeof Secrets>,
	thing: ThingId,
	value: Uint8Array,
	ctx: Context,
): Promise<string> {
	for (let attempt = 0; ; attempt++) {
		ctx.abortSignal?.throwIfAborted();
		try {
			return await secrets.put({ thing, value }, ctx);
		} catch (err) {
			// On a cold Pi boot (`testServer`), `pi.secrets.file` provisions asynchronously during seed setup.
			if (
				err instanceof PluginError &&
				(err.code === "pi.secrets.key-missing" || err.code === "pi.secrets.vault-failed") &&
				attempt < 40
			) {
				await delay(50, undefined, { signal: ctx.abortSignal });
				continue;
			}
			throw err;
		}
	}
}

function normalizeUserError(err: unknown): never {
	if (err instanceof PluginError) throw err;
	throw invalid("args", err instanceof Error ? err.message : String(err));
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [ProxmoxPanePreference, ProxmoxDefaultTimeframePreference, ProxmoxDashboardPreference]);

	const staging = new ProxmoxSecretStaging();
	const machineReviews = createMachineLinkReviews();
	const guestConsoles = createGuestConsoles();
	const overviewCache = new Map<
		ClusterId,
		{ expiresAt: number; stored: StoredClusterRecord; overview: ProxmoxClusterOverview }
	>();
	const gate = createSavedConnectionGate<ThingId, StoredClusterRecord>(sameConnection, changedConnection);
	const CredentialMaintenance = serveCredentialCleanup<StoredClusterRecord>(
		host,
		proxmoxPlugin,
		(self, thing) => ClusterRecord.at(self, thing as ClusterId),
		gate.edit,
		putSecretWithRetry,
	);

	const lifecycleInFlight = new Map<string, number>();
	const lifecycleKey = (source: ClusterId, vmid: number) => `${source}:${vmid}`;
	const lifecyclePending = (source: ClusterId, vmid: number) => lifecycleInFlight.has(lifecycleKey(source, vmid));

	const guestMachines = serveGuestMachines(host, lifecyclePending, async (thing, context, run, publish) => {
		const nativeStore = await context.get(ClusterRecord["~owner"].Store, {});
		const nativeSecrets = await context.get(Secrets, {});
		const read = async () => (await nativeStore.values.get(thing, context))?.value as StoredClusterRecord | undefined;
		return gate.run(
			thing,
			context.abortSignal,
			async () => {
				const saved = await read();
				if (
					!saved?.baseUrl.startsWith("https://") ||
					!saved.secretToken ||
					!saved.tokenId ||
					saved.readOnly ||
					!saved.allowDestructive
				)
					throw forbidden(
						"Proxmox guest Machines require saved HTTPS with mutations and destructive workflows enabled.",
					);
				return saved;
			},
			read,
			(saved, guard) => {
				if (saved.secretToken === null) throw changedConnection();
				return withSecret(
					nativeSecrets,
					{ thing, token: saved.secretToken },
					(bytes) =>
						run(
							{
								baseUrl: saved.baseUrl,
								tokenId: saved.tokenId,
								secret: new TextDecoder().decode(bytes),
								allowInsecureTls: saved.allowInsecureTls,
								readOnly: saved.readOnly,
								allowDestructive: saved.allowDestructive,
								dispatch: guard.dispatch,
							},
							saved.connectionRevision,
							guard,
						),
					withAbortSignal(guard.signal, context),
				);
			},
			(result, _saved, guard) => publish(result, withAbortSignal(guard.signal, context)),
		);
	});

	contribute(host, proxmoxPlugin.id("lifecycle"), (lifeSelf) => {
		lifeSelf.open(
			async () => null,
			async () => {
				guestConsoles.closeAll();
				gate.close();
				staging.close();
				machineReviews.clear();
				overviewCache.clear();
			},
		);
	});

	// 1. Signed-in person secret-staging & pre-make Test Connection contract.
	host.serve(
		ProxmoxDraft,
		(_params, principal) => {
			if (principal?.kind !== "person") {
				throw new Error("ProxmoxDraft requires a person principal.");
			}
			const person = principal.person;
			return {
				stageToken: async ({ tokenId, secret }) => {
					try {
						return staging.stage(person, { ...(tokenId !== undefined ? { tokenId } : {}), secret });
					} catch (err) {
						normalizeUserError(err);
					}
				},
				dropToken: async ({ tokenHandle }) => ({
					dropped: staging.drop(person, tokenHandle),
				}),
				testDraft: async ({ baseUrl, tokenId, allowInsecureTls, tokenHandle }, ctx) => {
					const startedAt = Date.now();
					try {
						ctx.abortSignal?.throwIfAborted();
						const normalizedUrl = normalizeProxmoxBaseUrl(baseUrl);
						const staged = staging.peek(person, tokenHandle);
						const effectiveTokenId = validateProxmoxTokenId(tokenId?.trim() || staged.tokenId);
						// The draft is available to any signed-in person. Keep the public-only
						// policy here and at DNS resolution; it does not apply to saved Things.
						assertPublicProxmoxHost(normalizedUrl);
						const { result } = await probeProxmoxConnection(
							{
								baseUrl: normalizedUrl,
								tokenId: effectiveTokenId,
								secret: staged.secret,
								allowInsecureTls,
								readOnly: true,
								allowDestructive: false,
							},
							{ signal: ctx.abortSignal, requirePublicAddress: true },
						);
						ctx.abortSignal?.throwIfAborted();
						return result;
					} catch (err) {
						ctx.abortSignal?.throwIfAborted();
						if (err instanceof DraftProbePolicyError) return draftPolicyRefusal(startedAt);
						normalizeUserError(err);
					}
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal?.kind === "person" ? allow({}) : deny("Proxmox secret staging requires a signed-in person."),
				),
		},
	);

	// 2. Workspace-inheritable `rcarmo.proxmox.cluster` Thing server.
	const acceptsPreviousConnection = {
		state: {
			config: ({ connectionStamp: _stamp, ...config }: ProxmoxClusterConfig & { connectionStamp?: string | null }) =>
				config,
		},
		methods: {
			setConnection: { args: (old: SetProxmoxConnection) => old },
			testConnection: { args: () => ({}) },
		},
	};
	thingServer(host, ClusterKind, {
		policy: { restrict: {} },
		accepts: {
			1: acceptsPreviousConnection,
			2: acceptsPreviousConnection,
			3: acceptsPreviousConnection,
			4: acceptsPreviousConnection,
		},
		values: [ClusterRecord, GuestEpoch],
		making: async ({ thing, input, by }, ctx) => {
			let baseUrl: string;
			let origin: string;
			let tokenId: string;
			try {
				baseUrl = normalizeProxmoxBaseUrl(input.baseUrl);
				origin = extractProxmoxOrigin(baseUrl);
				tokenId = validateProxmoxTokenId(input.tokenId);
			} catch (err) {
				normalizeUserError(err);
			}

			// Pi binds secrets in ordinary Thing making and retires them if the make fails.
			let secretToken: string | null = null;
			let tokenHint: string | null = null;

			if (input.tokenHandle !== undefined) {
				if (by.kind !== "person") throw invalid("args", "Only a person may submit a staged Proxmox token.");
				const taken = staging.take(by.person, input.tokenHandle);
				try {
					const secrets = await ctx.get(Secrets, {});
					secretToken = await putSecretWithRetry(secrets, thing, taken.secretBytes, ctx);
					tokenHint = taken.tokenHint;
				} finally {
					taken.secretBytes.fill(0);
				}
			}

			const initial: StoredClusterRecord = {
				connectionRevision: randomUUID(),
				credentialWriteFence: null,
				baseUrl,
				origin,
				tokenId,
				secretToken,
				tokenHint,
				allowInsecureTls: input.allowInsecureTls ?? EMPTY_STORED_CLUSTER.allowInsecureTls,
				readOnly: input.readOnly ?? EMPTY_STORED_CLUSTER.readOnly,
				allowDestructive: input.allowDestructive ?? EMPTY_STORED_CLUSTER.allowDestructive,
				status: secretToken ? { ...EMPTY_PROXMOX_HEALTH_STATUS, state: "unknown" } : EMPTY_PROXMOX_HEALTH_STATUS,
				machineLinks: [],
				machineLinksGeneration: null,
			};
			await ClusterRecord.start(thing, initial, ctx);
		},
		deleted: async (thing, ctx) => {
			guestMachines.invalidateSource(thing);
			guestConsoles.closeSource(thing);
			gate.invalidate(thing);
			overviewCache.delete(thing);
			await gate.edit(thing, ctx.abortSignal, async () => {
				const secrets = await ctx.get(Secrets, {});
				await secrets.keepOnly({ thing }, ctx);
			});
		},
		implement: ({ thing, workspace, caller, self: objSelf }) => {
			const record = ClusterRecord.at(objSelf, thing);
			const runtime = objSelf.registry(ServerRuntime);
			const secrets = objSelf.get(Secrets, {});
			const person = caller.kind === "person" ? caller.person : undefined;
			const things = objSelf.get(Things, {});

			const guestReadinessAuthority = (ctx: Ctx<PiRoamPrincipal>, context: Context = ctx) =>
				checkGuestReadinessAuthority(context, async (bounded) => {
					const refused = () =>
						forbidden("Proxmox guest readiness requires a Pi owner with cluster Edit", {
							message: messages.message("guestReadinessAuthority"),
						});
					if (caller.kind !== "person") throw refused();
					const callerKey = callerKeyOf(caller);
					const owner = await ctx.get(OwnerAccess, { callerKey });
					bounded.abortSignal?.throwIfAborted();
					const cluster = await things.answerOf({ workspace, thing, callerKey }, bounded);
					bounded.abortSignal?.throwIfAborted();
					if (
						owner.state.value.kind !== "live" ||
						!owner.owner.value ||
						cluster?.kind !== ClusterKind.name ||
						cluster.version !== ClusterKind.contract.version ||
						!cluster.ticks.includes("edit")
					)
						throw refused();
					return cluster.name;
				});

			const store = objSelf.get(ClusterRecord["~owner"].Store, {});
			const readCurrent = async (ctx: Context) =>
				(await store.values.get(thing, ctx))?.value as StoredClusterRecord | undefined;
			const invalidate = () => {
				guestMachines.invalidateSource(thing);
				guestConsoles.closeSource(thing);
				overviewCache.delete(thing);
				gate.invalidate(thing);
			};

			const epoch = GuestEpoch.at(objSelf, thing);
			const withGuestLifecycle = async <T>(
				auth: ProxmoxAuthConfig,
				ctx: Ctx<PiRoamPrincipal>,
				run: (auth: ProxmoxAuthConfig) => Promise<T>,
			) => {
				const fenced = new Set<number>();
				try {
					return await run({
						...auth,
						beforeGuestLifecycle: async (vmid, signal) => {
							// This hook runs inside the saved-connection dispatch turn, before the first byte is sent.
							signal?.throwIfAborted();
							const token = randomUUID();
							let all = false;
							await epoch.update((value) => {
								signal?.throwIfAborted();
								const next = advanceGuestEpoch(value, vmid, token);
								all = value.era !== next.era;
								return next;
							}, ctx);
							guestMachines.invalidateSource(thing, all ? undefined : vmid);
							guestConsoles.closeSource(thing, all ? undefined : vmid);
							signal?.throwIfAborted();
							if (!fenced.has(vmid)) {
								fenced.add(vmid);
								lifecycleInFlight.set(
									lifecycleKey(thing, vmid),
									(lifecycleInFlight.get(lifecycleKey(thing, vmid)) ?? 0) + 1,
								);
							}
						},
					});
				} finally {
					for (const vmid of fenced) {
						const count = lifecycleInFlight.get(lifecycleKey(thing, vmid)) ?? 0;
						if (count <= 1) lifecycleInFlight.delete(lifecycleKey(thing, vmid));
						else lifecycleInFlight.set(lifecycleKey(thing, vmid), count - 1);
					}
				}
			};

			const credentialEdit = (current: StoredClusterRecord, expected: StoredClusterRecord) =>
				sameConnection(current, expected) && current.credentialWriteFence === expected.credentialWriteFence;

			const prepareCredential = (expected: StoredClusterRecord, raw?: Uint8Array) =>
				// Use a server-owned reference as well as a server-owned context: release
				// of the caller's Thing reference must not interrupt vault journalling.
				runtime.value.host.root(async (ownerCtx) => {
					const maintenance = await ownerCtx.get(CredentialMaintenance, {});
					return maintenance.prepare(
						{
							thing,
							previous: expected.secretToken,
							connectionRevision: expected.connectionRevision,
							credentialWriteFence: expected.credentialWriteFence,
							...(raw !== undefined ? { raw } : {}),
						},
						ownerCtx,
					);
				}, BACKGROUND_CONTEXT);

			const commitEdit = async (
				ctx: Ctx<PiRoamPrincipal>,
				update: (current: StoredClusterRecord) => StoredClusterRecord,
			) => {
				const revision = randomUUID();
				const outcome: {
					transition?: { changed: boolean; committed: StoredClusterRecord };
				} = {};
				await record.update((cur) => {
					ctx.abortSignal?.throwIfAborted();
					if (!cur.baseUrl) throw changedConnection();
					const next = update(cur);
					const changed = !sameConnection(cur, next);
					const committed: StoredClusterRecord = !changed
						? cur
						: {
								...next,
								connectionRevision: revision,
								status: hasStoredCredential(next)
									? { ...EMPTY_PROXMOX_HEALTH_STATUS, state: "unknown" }
									: EMPTY_PROXMOX_HEALTH_STATUS,
							};
					// Chord settles this overlay at commit; nothing read from it may escape the updater.
					outcome.transition = {
						changed,
						committed: {
							...committed,
							status: { ...committed.status },
						},
					};
					return committed;
				}, ctx);
				const transition = outcome.transition;
				if (!transition) throw changedConnection();
				if (transition.changed) invalidate();
				return transition.committed;
			};

			const checkScope = (match: ConnectionMatch, ctx: Context) =>
				assertConnectionScope(things, caller, ClusterKind.name, thing, workspace, match.scope, ctx);
			const checkStamp = (match: ConnectionMatch, stored: StoredClusterRecord) => {
				if (publicConnectionStamp(stored.connectionRevision) !== match.stamp) throw changedConnection();
			};

			const withClusterAuth = async <T>(
				ctx: Ctx<PiRoamPrincipal>,
				run: (
					auth: ProxmoxAuthConfig,
					stored: StoredClusterRecord,
					signal: AbortSignal,
					guard: SavedConnectionGuard<StoredClusterRecord>,
				) => Promise<T>,
				publish?: (
					result: T,
					stored: StoredClusterRecord,
					guard: SavedConnectionGuard<StoredClusterRecord>,
				) => void | Promise<void>,
				validate?: (stored: StoredClusterRecord) => void,
				match?: ConnectionMatch,
			): Promise<T> => {
				try {
					return await gate.run(
						thing,
						ctx.abortSignal,
						async () => {
							if (match) await checkScope(match, ctx);
							const stored = await readCurrent(ctx);
							if (!stored?.baseUrl || !stored.tokenId || stored.secretToken === null) {
								throw invalid("args", "Proxmox cluster has no bound API token. Add one in cluster Settings.");
							}
							validate?.(stored);
							if (match) checkStamp(match, stored);
							return stored;
						},
						() => readCurrent(ctx),
						(stored, guard) => {
							if (stored.secretToken === null) throw changedConnection();
							return withSecret(
								secrets,
								{ thing, token: stored.secretToken },
								(secretBytes) =>
									run(
										{
											baseUrl: stored.baseUrl,
											tokenId: stored.tokenId,
											secret: new TextDecoder().decode(secretBytes),
											allowInsecureTls: stored.allowInsecureTls,
											readOnly: stored.readOnly,
											allowDestructive: stored.allowDestructive,
											dispatch: match
												? (start, beforeStart) =>
														guard.dispatch(start, async () => {
															await beforeStart?.();
															await checkScope(match, withAbortSignal(guard.signal, ctx));
														})
												: guard.dispatch,
										},
										stored,
										guard.signal,
										guard,
									),
								withAbortSignal(guard.signal, ctx),
							);
						},
						match
							? async (result, stored, guard) => {
									await checkScope(match, withAbortSignal(guard.signal, ctx));
									await publish?.(result, stored, guard);
								}
							: publish,
					);
				} catch (err) {
					if (valueUnavailable(err))
						throw invalid(
							"args",
							"The saved Proxmox API token can no longer be unlocked by Pi's vault. Replace the token in cluster Settings.",
						);
					throw err;
				}
			};

			const publishHealth = async (
				status: ProxmoxHealthStatus,
				guard: SavedConnectionGuard<StoredClusterRecord>,
				ctx: Ctx<PiRoamPrincipal>,
			) => {
				await record.update((cur) => {
					guard.assertRecordCurrent(cur);
					return { ...cur, status };
				}, ctx);
				await guard.assertCurrent();
			};

			const setConnection = async (
				input: SetProxmoxConnection & { match?: ConnectionMatch },
				ctx: Ctx<PiRoamPrincipal>,
			) =>
				gate.edit(thing, ctx.abortSignal, async () => {
					if (input.match) {
						if (
							input.allowInsecureTls === undefined ||
							input.baseUrl !== undefined ||
							input.tokenHandle !== undefined ||
							input.tokenId !== undefined
						)
							throw invalid("args", "A saved certificate preference can only change certificate verification.");
						await checkScope(input.match, ctx);
					}
					let baseUrl: string | undefined;
					let origin: string | undefined;
					let tokenId: string | undefined;
					try {
						if (input.baseUrl !== undefined) {
							baseUrl = normalizeProxmoxBaseUrl(input.baseUrl);
							origin = extractProxmoxOrigin(baseUrl);
						}
						if (input.tokenId !== undefined) tokenId = validateProxmoxTokenId(input.tokenId);
					} catch (err) {
						normalizeUserError(err);
					}

					let candidate: string | null = null;
					let hint: string | undefined;
					let expected: StoredClusterRecord | undefined;
					if (input.tokenHandle !== undefined) {
						if (person === undefined) throw invalid("args", "Only a person may submit a staged Proxmox token.");
						expected = await readCurrent(ctx);
						if (!expected?.baseUrl) throw changedConnection();
						const taken = staging.take(person, input.tokenHandle);
						try {
							// Only the vault put and durable cleanup admission outlive the caller.
							// The connection edit must still commit under the admitted, cancellable context.
							ctx.abortSignal?.throwIfAborted();
							candidate = await prepareCredential(expected, taken.secretBytes);
							if (candidate === null) throw changedConnection();
							hint = taken.tokenHint;
							tokenId ??= taken.tokenId;
						} finally {
							taken.secretBytes.fill(0);
						}
					}

					const committed = await commitEdit(ctx, (cur) => {
						if (input.match) {
							checkStamp(input.match, cur);
							if (!cur.baseUrl.startsWith("https://")) throw changedConnection();
						}
						if (expected && !credentialEdit(cur, expected)) {
							if (expected.baseUrl !== cur.baseUrl) {
								throw invalid("args", "proxmox: destination changed during token replacement", {
									message: messages.message("tokenEndpointChanged"),
								});
							}
							throw changedConnection();
						}
						if (
							baseUrl !== undefined &&
							baseUrl !== cur.baseUrl &&
							hasStoredCredential(cur) &&
							candidate === null
						) {
							throw invalid("args", "proxmox: new destination requires token re-entry", {
								message: messages.message("tokenRequiredForNewOrigin"),
							});
						}
						return {
							...cur,
							baseUrl: baseUrl ?? cur.baseUrl,
							origin: origin ?? cur.origin,
							tokenId: tokenId ?? cur.tokenId,
							secretToken: candidate ?? cur.secretToken,
							tokenHint: hint ?? cur.tokenHint,
							allowInsecureTls:
								baseUrl !== undefined && baseUrl !== cur.baseUrl
									? false
									: (input.allowInsecureTls ?? cur.allowInsecureTls),
						};
					});
					return toClusterConfig(committed);
				});

			const consoleScope = () => {
				if (caller.kind !== "person") throw consoleUnavailable();
				return { actor: callerKeyOf(caller), workspace, cluster: thing };
			};
			const withConsoleAuthority = async (id: string, ctx: Ctx<PiRoamPrincipal>) => {
				const scope = consoleScope();
				try {
					await guestReadinessAuthority(ctx);
					ctx.abortSignal?.throwIfAborted();
					return scope;
				} catch (error) {
					guestConsoles.close(scope, id);
					throw error;
				}
			};

			return {
				guestReadinessSource: () => {
					if (caller.kind !== "person") return constant(null);
					const owner = objSelf.get(OwnerAccess, { callerKey: callerKeyOf(caller) }).owner;
					return objSelf.derive([record.value, owner], ([stored, isOwner]) =>
						isOwner ? stored.connectionRevision : null,
					);
				},
				reviewGuestReadiness: async ({ guest, sourceRevision }, ctx) => {
					await guestReadinessAuthority(ctx);
					return withClusterAuth(
						ctx,
						async (auth, _stored, signal, guard) => {
							const registration = await readGuestReadinessRegistration(
								auth,
								guard.dispatch,
								guest,
								signal,
								() => guestReadinessAuthority(ctx, withAbortSignal(signal, ctx)),
							);
							return { cluster: thing, guest, ...registration, route: "unavailable" as const };
						},
						async (_result, _stored, guard) => {
							await guestReadinessAuthority(ctx, withAbortSignal(guard.signal, ctx));
						},
						(stored) => {
							if (stored.connectionRevision !== sourceRevision) {
								throw invalid("args", "Proxmox: guestReadinessSourceChanged", {
									message: messages.message("guestReadinessSourceChanged"),
								});
							}
							if (!stored.baseUrl.startsWith("https://")) {
								throw invalid("args", "Proxmox: guestReadinessVerifiedHttps", {
									message: messages.message("guestReadinessVerifiedHttps"),
								});
							}
						},
					);
				},
				openGuestConsole: async ({ guest, sourceRevision, serial, acceptLxcRoot }, ctx) => {
					const scope = consoleScope();
					const principal = ctx.principal;
					if (principal?.kind !== "person" || caller.kind !== "person" || principal.person !== caller.person)
						throw consoleUnavailable();
					await guestReadinessAuthority(ctx);
					if (lifecyclePending(thing, guest.vmid)) throw consoleUnavailable();
					return guestConsoles.open(scope, guest.vmid, ctx.abortSignal, (signal, output, publish) =>
						runtime.value.host.root(
							async (session) => {
								await withClusterAuth(
									session,
									(auth, _stored, guarded, guard) =>
										connectGuestConsole({
											auth,
											dispatch: guard.dispatch,
											guest,
											serial,
											acceptLxcRoot,
											signal: guarded,
											output,
											publish,
											approve: async (beforeStart) => {
												if (lifecyclePending(thing, guest.vmid)) throw consoleUnavailable();
												await guestReadinessAuthority(session, withAbortSignal(beforeStart, session));
											},
										}),
									undefined,
									(stored) => {
										if (
											stored.connectionRevision !== sourceRevision ||
											!stored.baseUrl.startsWith("https://") ||
											stored.readOnly ||
											!stored.allowDestructive
										)
											throw consoleUnavailable();
									},
								);
							},
							withAbortSignal(signal, BACKGROUND_CONTEXT),
							{ principal },
						),
					);
				},
				readGuestConsole: async ({ console }, ctx) =>
					guestConsoles.read(await withConsoleAuthority(console, ctx), console),
				inputGuestConsole: async ({ console, input }, ctx) => {
					const scope = await withConsoleAuthority(console, ctx);
					const bytes = Buffer.from(input, "base64");
					if (bytes.toString("base64") !== input) throw consoleUnavailable();
					await guestConsoles.wire(scope, console).input(bytes);
					return null;
				},
				resizeGuestConsole: async ({ console, cols, rows }, ctx) => {
					const scope = await withConsoleAuthority(console, ctx);
					await guestConsoles.wire(scope, console).resize(cols, rows);
					return null;
				},
				closeGuestConsole: async ({ console }) => {
					guestConsoles.close(consoleScope(), console);
					return null;
				},
				...machineLinkMethods({
					thing,
					workspace,
					caller,
					things,
					reviews: machineReviews,
					readCurrent,
					update: record.update,
					withClusterAuth,
					serialize: (ctx, run) => gate.edit(thing, ctx.abortSignal, run),
				}),
				summary: () => objSelf.derive([record.value], ([stored]) => toClusterSummary(stored)),
				config: () =>
					objSelf.derive([record.value], ([stored]) => ({
						...toClusterConfig(stored),
						connectionStamp: publicConnectionStamp(stored.connectionRevision),
					})),

				overview: async ({ refresh }, ctx) => {
					if (!refresh && overviewCache.has(thing)) {
						const hit = await gate.edit(thing, ctx.abortSignal, async () => {
							const cached = overviewCache.get(thing);
							if (!cached || cached.expiresAt <= Date.now()) return undefined;
							const stored = await readCurrent(ctx);
							ctx.abortSignal?.throwIfAborted();
							if (
								stored?.secretToken &&
								sameConnection(cached.stored, stored) &&
								overviewCache.get(thing) === cached
							) {
								return cached.overview;
							}
							return undefined;
						});
						if (hit) return hit;
					}

					const { overview } = await withClusterAuth(
						ctx,
						async (auth, stored, signal) => {
							const summaryBase = toClusterSummary(stored);
							return fetchProxmoxClusterOverview(
								auth,
								{
									baseUrlHost: summaryBase.baseUrlHost,
									tokenId: summaryBase.tokenId,
									tokenConfigured: summaryBase.tokenConfigured,
									tokenHint: summaryBase.tokenHint,
									allowInsecureTls: summaryBase.allowInsecureTls,
									readOnly: summaryBase.readOnly,
									allowDestructive: summaryBase.allowDestructive,
								},
								{ signal },
							);
						},
						async ({ overview, health }, stored, guard) => {
							await publishHealth(health, guard, ctx);
							const now = Date.now();
							retainOverview(
								overviewCache,
								thing,
								{ expiresAt: now + OVERVIEW_CACHE_TTL_MS, stored, overview },
								now,
							);
						},
					);
					return overview;
				},

				workflow: async (call, ctx) =>
					withClusterAuth(
						ctx,
						(auth, _stored, signal) =>
							withGuestLifecycle(auth, ctx, (guarded) => runProxmoxWorkflow(guarded, call, { signal })),
						(out) => {
							const spec = out.workflow;
							if (
								spec.includes(".start") ||
								spec.includes(".stop") ||
								spec.includes(".create") ||
								spec.includes(".delete")
							) {
								overviewCache.delete(thing);
							}
						},
					),

				request: async (call, ctx) =>
					withClusterAuth(ctx, (auth, _stored, signal) =>
						withGuestLifecycle(auth, ctx, (guarded) => executeProxmoxRequestCall(guarded, call, { signal })),
					),

				setConnection,
				setToken: (input, ctx) => setConnection(input, ctx),

				clearToken: async (_args, ctx) =>
					gate.edit(thing, ctx.abortSignal, async () => {
						const expected = await readCurrent(ctx);
						if (!expected) throw changedConnection();
						ctx.abortSignal?.throwIfAborted();
						if (expected.secretToken !== null) await prepareCredential(expected);
						const committed = await commitEdit(ctx, (cur) => {
							if (!credentialEdit(cur, expected)) throw changedConnection();
							return { ...cur, secretToken: null, tokenHint: null };
						});
						return toClusterConfig(committed);
					}),

				setSafety: async ({ readOnly, allowDestructive }, ctx) =>
					gate.edit(thing, ctx.abortSignal, async () => {
						const committed = await commitEdit(ctx, (cur) => ({
							...cur,
							readOnly: readOnly ?? cur.readOnly,
							allowDestructive: allowDestructive ?? cur.allowDestructive,
						}));
						return toClusterConfig(committed);
					}),

				testConnection: async ({ match }, ctx) => {
					const { result } = await withClusterAuth(
						ctx,
						(auth, _stored, signal) => probeProxmoxConnection(auth, { signal }),
						async ({ health }, _stored, guard) => {
							await publishHealth(health, guard, ctx);
							overviewCache.delete(thing);
						},
						undefined,
						match,
					);
					return result;
				},
			};
		},
	});
});
