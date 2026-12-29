// Server facet for `rcarmo.portainer`:
// - Contributes non-secret personal preferences (`PortainerPanePreference`, `PortainerDefaultFilterPreference`).
// - Serves `PortainerDraft` (signed-in people only) for staging one-time API key handles and pre-make Test connection.
// - Serves `EndpointKind` (`rcarmo.portainer.endpoint`) storing encrypted API keys in `pi.secrets` (`Secrets.put` /
//   `withSecret` / `Secrets.keepOnly`) so keys appear in Vault settings, migrate automatically across vaults,
//   are purged on endpoint deletion, and never enter worker memory or browser responses.

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	allow,
	awaitWithContext,
	BACKGROUND_CONTEXT,
	bool,
	type Context,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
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
import { ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { serveCredentialCleanup } from "../../shared/saved-connection/credential-cleanup.server.ts";
import { createSavedConnectionGate, type SavedConnectionGuard } from "../../shared/saved-connection/guard.server.ts";
import {
	assertPublicPortainerHost,
	DraftProbePolicyError,
	executePortainerRequestCall,
	fetchPortainerOverview,
	type PortainerAuthConfig,
	probePortainerConnection,
	runPortainerWorkflow,
} from "./client.ts";
import {
	EMPTY_PORTAINER_HEALTH_STATUS,
	type EndpointId,
	EndpointKind,
	extractPortainerHostLabel,
	extractPortainerOrigin,
	messages,
	normalizePortainerBaseUrl,
	PORTAINER_WORKFLOW_CAPABILITIES,
	type PortainerConnectionTestResult,
	PortainerDashboardPreference,
	PortainerDefaultFilterPreference,
	PortainerDraft,
	type PortainerEndpointConfig,
	type PortainerEndpointSummary,
	type PortainerHealthStatus,
	PortainerHealthStatusSchema,
	type PortainerOverview,
	PortainerPanePreference,
	type SetPortainerConnection,
} from "./contract.ts";
import { serveContainerMachines } from "./machine.server.ts";
import { PORTAINER_MACHINE_RELEASED } from "./machine-contract.ts";
import { refused } from "./machine-policy.ts";
import { portainerPlugin } from "./plugin.ts";
import { PortainerSecretStaging } from "./staging.ts";

const StoredEndpointRecordSchema = obj({
	connectionRevision: union([str(), nul()]),
	credentialWriteFence: union([str(), nul()]),
	baseUrl: str(),
	origin: str(),
	secretToken: union([str(), nul()]),
	keyHint: union([str(), nul()]),
	allowInsecureTls: bool(),
	readOnly: bool(),
	allowDestructive: bool(),
	status: PortainerHealthStatusSchema,
});
type StoredEndpointRecord = Static<typeof StoredEndpointRecordSchema>;

const EMPTY_STORED_ENDPOINT: StoredEndpointRecord = {
	connectionRevision: null,
	credentialWriteFence: null,
	baseUrl: "",
	origin: "",
	secretToken: null,
	keyHint: null,
	allowInsecureTls: false,
	readOnly: true,
	allowDestructive: false,
	status: EMPTY_PORTAINER_HEALTH_STATUS,
};

const EndpointRecord = portainerPlugin.thingValue(EndpointKind, "record", {
	version: 3,
	schema: StoredEndpointRecordSchema,
	empty: EMPTY_STORED_ENDPOINT,
	migrate: (old) => {
		const { pendingSealed: _pending, ...stored } = old as Omit<
			StoredEndpointRecord,
			"connectionRevision" | "credentialWriteFence"
		> & {
			readonly connectionRevision?: string | null;
			readonly pendingSealed?: unknown;
		};
		// No outbound operation can turn an old pre-make seal into a saved credential.
		return { ...stored, connectionRevision: stored.connectionRevision ?? null, credentialWriteFence: null };
	},
});

const OVERVIEW_CACHE_TTL_MS = 5_000;

const OVERVIEW_CACHE_LIMIT = 128;

function sameConnection(left: StoredEndpointRecord, right: StoredEndpointRecord): boolean {
	return (
		left.connectionRevision === right.connectionRevision &&
		left.baseUrl === right.baseUrl &&
		left.secretToken === right.secretToken &&
		left.allowInsecureTls === right.allowInsecureTls &&
		left.readOnly === right.readOnly &&
		left.allowDestructive === right.allowDestructive
	);
}

function hasStoredCredential(stored: StoredEndpointRecord): boolean {
	return stored.secretToken !== null;
}

function changedConnection() {
	return invalid("args", "Portainer endpoint credentials or safety settings changed; retry the operation.");
}

function draftPolicyRefusal(startedAt: number): PortainerConnectionTestResult {
	const checkedAt = Date.now();
	return {
		ok: false,
		checkedAt,
		latencyMs: Math.max(0, checkedAt - startedAt),
		portainerVersion: null,
		environmentCount: 0,
		onlineEnvironmentCount: 0,
		stackCount: 0,
		containerCount: 0,
		error: "Before saving, Portainer can only test public hosts. Choose Save anyway, then use Test connection in Settings.",
	};
}

function toEndpointSummary(stored: StoredEndpointRecord): PortainerEndpointSummary {
	const keyConfigured = hasStoredCredential(stored);
	return {
		baseUrlHost: stored.baseUrl ? extractPortainerHostLabel(stored.baseUrl) : "",
		keyConfigured,
		keyHint: keyConfigured ? stored.keyHint : null,
		allowInsecureTls: stored.allowInsecureTls,
		readOnly: stored.readOnly,
		allowDestructive: stored.allowDestructive,
		status: keyConfigured ? stored.status : EMPTY_PORTAINER_HEALTH_STATUS,
	};
}

function toEndpointConfig(stored: StoredEndpointRecord): PortainerEndpointConfig {
	const keyConfigured = hasStoredCredential(stored);
	return {
		baseUrl: stored.baseUrl,
		origin: stored.origin,
		keyConfigured,
		keyHint: keyConfigured ? stored.keyHint : null,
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
	self.contribute(Preferences, [
		PortainerPanePreference,
		PortainerDefaultFilterPreference,
		PortainerDashboardPreference,
	]);

	const staging = new PortainerSecretStaging();
	const overviewCache = new Map<
		string,
		{ expiresAt: number; stored: StoredEndpointRecord; overview: PortainerOverview }
	>();
	const gate = createSavedConnectionGate<ThingId, StoredEndpointRecord>(sameConnection, changedConnection);
	const CredentialMaintenance = serveCredentialCleanup<StoredEndpointRecord>(
		host,
		portainerPlugin,
		(self, thing) => EndpointRecord.at(self, thing as EndpointId),
		gate.edit,
		putSecretWithRetry,
	);

	const machines =
		PORTAINER_MACHINE_RELEASED && process.platform === "linux"
			? serveContainerMachines(host, async (source, ctx, context, run, publish) => {
					const store = await awaitWithContext(ctx.get(EndpointRecord["~owner"].Store, {}), context);
					const read = async () =>
						(await store.values.get(source, context))?.value as StoredEndpointRecord | undefined;
					const secrets = await awaitWithContext(ctx.get(Secrets, {}), context);
					return gate.run(
						source,
						context.abortSignal,
						async () => {
							const saved = await read();
							if (
								!saved?.connectionRevision ||
								saved.secretToken === null ||
								saved.readOnly ||
								!saved.allowDestructive ||
								saved.allowInsecureTls
							)
								throw refused("the saved source is ineligible");
							return saved;
						},
						read,
						(saved, guard) =>
							withSecret(
								secrets,
								{ thing: source, token: saved.secretToken! },
								(bytes) =>
									run(
										{
											baseUrl: saved.baseUrl,
											apiKey: new TextDecoder().decode(bytes),
											allowInsecureTls: saved.allowInsecureTls,
											readOnly: saved.readOnly,
											allowDestructive: saved.allowDestructive,
											dispatch: guard.dispatch,
										},
										saved.connectionRevision!,
										guard.signal,
									),
								withAbortSignal(guard.signal, context),
							),
						publish,
					);
				})
			: undefined;

	const clearOverviewCacheForThing = (thing: EndpointId) => {
		const prefix = `${thing}:`;
		for (const key of [...overviewCache.keys()]) {
			if (key.startsWith(prefix)) overviewCache.delete(key);
		}
	};

	contribute(host, portainerPlugin.id("lifecycle"), (lifeSelf) => {
		lifeSelf.open(
			async () => null,
			async () => {
				gate.close();
				staging.close();
				overviewCache.clear();
			},
		);
	});

	// 1. Signed-in person secret-staging & pre-make Test connection contract.
	host.serve(
		PortainerDraft,
		(_params, principal) => {
			if (principal?.kind !== "person") {
				throw new Error("PortainerDraft requires a person principal.");
			}
			const person = principal.person;
			return {
				stageKey: async ({ secret }) => {
					try {
						return staging.stage(person, { secret });
					} catch (err) {
						normalizeUserError(err);
					}
				},
				dropKey: async ({ keyHandle }) => ({
					dropped: staging.drop(person, keyHandle),
				}),
				testDraft: async ({ baseUrl, allowInsecureTls, keyHandle }, ctx) => {
					const startedAt = Date.now();
					try {
						ctx.abortSignal?.throwIfAborted();
						const normalizedUrl = normalizePortainerBaseUrl(baseUrl);
						const staged = staging.peek(person, keyHandle);
						// The draft is available to any signed-in person. Keep the public-only
						// policy here and at DNS resolution; it does not apply to saved Things.
						assertPublicPortainerHost(normalizedUrl);
						const { result } = await probePortainerConnection(
							{
								baseUrl: normalizedUrl,
								apiKey: staged.apiKey,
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
					principal?.kind === "person" ? allow({}) : deny("Portainer secret staging requires a signed-in person."),
				),
		},
	);

	// 2. Workspace-inheritable `rcarmo.portainer.endpoint` Thing server.
	thingServer(host, EndpointKind, {
		policy: { restrict: {} },
		values: [EndpointRecord],
		making: async ({ thing, input, by }, ctx) => {
			let baseUrl: string;
			let origin: string;
			try {
				baseUrl = normalizePortainerBaseUrl(input.baseUrl);
				origin = extractPortainerOrigin(baseUrl);
			} catch (err) {
				normalizeUserError(err);
			}

			// Pi binds secrets in ordinary Thing making and retires them if the make fails.
			let secretToken: string | null = null;
			let keyHint: string | null = null;

			if (input.keyHandle !== undefined) {
				if (by.kind !== "person") throw invalid("args", "Only a person may submit a staged Portainer API key.");
				const taken = staging.take(by.person, input.keyHandle);
				try {
					const secrets = await ctx.get(Secrets, {});
					secretToken = await putSecretWithRetry(secrets, thing, taken.secretBytes, ctx);
					keyHint = taken.keyHint;
				} finally {
					taken.secretBytes.fill(0);
				}
			}

			const initial: StoredEndpointRecord = {
				connectionRevision: randomUUID(),
				credentialWriteFence: null,
				baseUrl,
				origin,
				secretToken,
				keyHint,
				allowInsecureTls: input.allowInsecureTls ?? EMPTY_STORED_ENDPOINT.allowInsecureTls,
				readOnly: input.readOnly ?? EMPTY_STORED_ENDPOINT.readOnly,
				allowDestructive: input.allowDestructive ?? EMPTY_STORED_ENDPOINT.allowDestructive,
				status: secretToken
					? { ...EMPTY_PORTAINER_HEALTH_STATUS, state: "unknown" }
					: EMPTY_PORTAINER_HEALTH_STATUS,
			};
			await EndpointRecord.start(thing, initial, ctx);
		},
		deleted: async (thing, ctx) => {
			machines?.invalidateSource(thing);
			gate.invalidate(thing);
			clearOverviewCacheForThing(thing);
			await gate.edit(thing, ctx.abortSignal, async () => {
				const secrets = await ctx.get(Secrets, {});
				await secrets.keepOnly({ thing }, ctx);
			});
		},
		implement: ({ thing, caller, self: objSelf }) => {
			const record = EndpointRecord.at(objSelf, thing);
			const runtime = objSelf.registry(ServerRuntime);
			const secrets = objSelf.get(Secrets, {});
			const person = caller.kind === "person" ? caller.person : undefined;

			const store = objSelf.get(EndpointRecord["~owner"].Store, {});
			const readCurrent = async (ctx: Context) =>
				(await store.values.get(thing, ctx))?.value as StoredEndpointRecord | undefined;
			const invalidate = () => {
				machines?.invalidateSource(thing);
				clearOverviewCacheForThing(thing);
				gate.invalidate(thing);
			};

			const credentialEdit = (current: StoredEndpointRecord, expected: StoredEndpointRecord) =>
				sameConnection(current, expected) && current.credentialWriteFence === expected.credentialWriteFence;

			const prepareCredential = (expected: StoredEndpointRecord, raw?: Uint8Array) =>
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
				update: (current: StoredEndpointRecord) => StoredEndpointRecord,
			) => {
				const revision = randomUUID();
				const outcome: {
					transition?: { changed: boolean; committed: StoredEndpointRecord };
				} = {};
				await record.update((cur) => {
					ctx.abortSignal?.throwIfAborted();
					if (!cur.baseUrl) throw changedConnection();
					const next = update(cur);
					const changed = !sameConnection(cur, next);
					const committed: StoredEndpointRecord = !changed
						? cur
						: {
								...next,
								connectionRevision: revision,
								status: hasStoredCredential(next)
									? { ...EMPTY_PORTAINER_HEALTH_STATUS, state: "unknown" }
									: EMPTY_PORTAINER_HEALTH_STATUS,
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

			const withEndpointAuth = async <T>(
				ctx: Ctx<PiRoamPrincipal>,
				run: (auth: PortainerAuthConfig, stored: StoredEndpointRecord, signal: AbortSignal) => Promise<T>,
				publish?: (
					result: T,
					stored: StoredEndpointRecord,
					guard: SavedConnectionGuard<StoredEndpointRecord>,
				) => void | Promise<void>,
			): Promise<T> => {
				try {
					return await gate.run(
						thing,
						ctx.abortSignal,
						async () => {
							const stored = await readCurrent(ctx);
							if (!stored?.baseUrl || stored.secretToken === null) {
								throw invalid("args", "Portainer endpoint has no bound API key. Add one in endpoint Settings.");
							}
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
											apiKey: new TextDecoder().decode(secretBytes),
											allowInsecureTls: stored.allowInsecureTls,
											readOnly: stored.readOnly,
											allowDestructive: stored.allowDestructive,
											dispatch: guard.dispatch,
										},
										stored,
										guard.signal,
									),
								withAbortSignal(guard.signal, ctx),
							);
						},
						publish,
					);
				} catch (err) {
					if (valueUnavailable(err))
						throw invalid(
							"args",
							"The saved Portainer API key can no longer be unlocked by Pi's vault. Replace the API key in endpoint Settings.",
						);
					throw err;
				}
			};

			const publishHealth = async (
				status: PortainerHealthStatus,
				guard: SavedConnectionGuard<StoredEndpointRecord>,
				ctx: Ctx<PiRoamPrincipal>,
			) => {
				await record.update((cur) => {
					guard.assertRecordCurrent(cur);
					return { ...cur, status };
				}, ctx);
				await guard.assertCurrent();
			};

			const setConnection = async (input: SetPortainerConnection, ctx: Ctx<PiRoamPrincipal>) =>
				gate.edit(thing, ctx.abortSignal, async () => {
					let baseUrl: string | undefined;
					let origin: string | undefined;
					try {
						if (input.baseUrl !== undefined) {
							baseUrl = normalizePortainerBaseUrl(input.baseUrl);
							origin = extractPortainerOrigin(baseUrl);
						}
					} catch (err) {
						normalizeUserError(err);
					}

					let candidate: string | null = null;
					let hint: string | undefined;
					let expected: StoredEndpointRecord | undefined;
					if (input.keyHandle !== undefined) {
						if (person === undefined)
							throw invalid("args", "Only a person may submit a staged Portainer API key.");
						expected = await readCurrent(ctx);
						if (!expected?.baseUrl) throw changedConnection();
						const taken = staging.take(person, input.keyHandle);
						try {
							// Only the vault put and durable cleanup admission outlive the caller.
							// The connection edit must still commit under the admitted, cancellable context.
							ctx.abortSignal?.throwIfAborted();
							candidate = await prepareCredential(expected, taken.secretBytes);
							if (candidate === null) throw changedConnection();
							hint = taken.keyHint;
						} finally {
							taken.secretBytes.fill(0);
						}
					}

					const committed = await commitEdit(ctx, (cur) => {
						if (expected && !credentialEdit(cur, expected)) {
							if (expected.baseUrl !== cur.baseUrl) {
								throw invalid("args", "portainer: destination changed during API key replacement", {
									message: messages.message("keyEndpointChanged"),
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
							throw invalid("args", "portainer: new destination requires API key re-entry", {
								message: messages.message("keyRequiredForNewOrigin"),
							});
						}
						return {
							...cur,
							baseUrl: baseUrl ?? cur.baseUrl,
							origin: origin ?? cur.origin,
							secretToken: candidate ?? cur.secretToken,
							keyHint: hint ?? cur.keyHint,
							allowInsecureTls: input.allowInsecureTls ?? cur.allowInsecureTls,
						};
					});
					return toEndpointConfig(committed);
				});

			return {
				summary: () => objSelf.derive([record.value], ([stored]) => toEndpointSummary(stored)),
				config: () => objSelf.derive([record.value], ([stored]) => toEndpointConfig(stored)),

				overview: async ({ refresh, environmentId }, ctx) => {
					const cacheKey = `${thing}:${environmentId ?? "default"}`;
					if (!refresh && overviewCache.has(cacheKey)) {
						const hit = await gate.edit(thing, ctx.abortSignal, async () => {
							const cached = overviewCache.get(cacheKey);
							if (!cached || cached.expiresAt <= Date.now()) return undefined;
							const stored = await readCurrent(ctx);
							ctx.abortSignal?.throwIfAborted();
							if (
								stored?.secretToken &&
								sameConnection(cached.stored, stored) &&
								overviewCache.get(cacheKey) === cached
							) {
								return cached.overview;
							}
							return undefined;
						});
						if (hit) return hit;
					}

					const { overview } = await withEndpointAuth(
						ctx,
						async (auth, stored, signal) => {
							const summaryBase = toEndpointSummary(stored);
							return fetchPortainerOverview(
								auth,
								{
									baseUrlHost: summaryBase.baseUrlHost,
									keyConfigured: summaryBase.keyConfigured,
									keyHint: summaryBase.keyHint,
									allowInsecureTls: summaryBase.allowInsecureTls,
									readOnly: summaryBase.readOnly,
									allowDestructive: summaryBase.allowDestructive,
								},
								{
									...(environmentId !== undefined ? { environmentId } : {}),
									signal,
								},
							);
						},
						async ({ overview, health }, stored, guard) => {
							await publishHealth(health, guard, ctx);
							overviewCache.delete(cacheKey);
							overviewCache.set(cacheKey, { expiresAt: Date.now() + OVERVIEW_CACHE_TTL_MS, stored, overview });
							if (overviewCache.size > OVERVIEW_CACHE_LIMIT) {
								const oldest = overviewCache.keys().next().value;
								if (oldest !== undefined) overviewCache.delete(oldest);
							}
						},
					);
					return overview;
				},

				workflow: async (call, ctx) =>
					withEndpointAuth(
						ctx,
						(auth, _stored, signal) => runPortainerWorkflow(auth, call, { signal }),
						(out) => {
							if (PORTAINER_WORKFLOW_CAPABILITIES[out.workflow]?.mutating) {
								clearOverviewCacheForThing(thing);
							}
						},
					),

				request: async (call, ctx) =>
					withEndpointAuth(
						ctx,
						(auth, _stored, signal) => executePortainerRequestCall(auth, call, { signal }),
						() => {
							if (
								(call.method ?? "GET") !== "GET" ||
								call.requests?.some((item) => (item.method ?? "GET") !== "GET")
							) {
								clearOverviewCacheForThing(thing);
							}
						},
					),

				setConnection,
				setApiKey: (input, ctx) => setConnection(input, ctx),

				clearApiKey: async (_args, ctx) =>
					gate.edit(thing, ctx.abortSignal, async () => {
						const expected = await readCurrent(ctx);
						if (!expected) throw changedConnection();
						ctx.abortSignal?.throwIfAborted();
						if (expected.secretToken !== null) await prepareCredential(expected);
						const committed = await commitEdit(ctx, (cur) => {
							if (!credentialEdit(cur, expected)) throw changedConnection();
							return { ...cur, secretToken: null, keyHint: null };
						});
						return toEndpointConfig(committed);
					}),

				setSafety: async ({ readOnly, allowDestructive }, ctx) =>
					gate.edit(thing, ctx.abortSignal, async () => {
						const committed = await commitEdit(ctx, (cur) => ({
							...cur,
							readOnly: readOnly ?? cur.readOnly,
							allowDestructive: allowDestructive ?? cur.allowDestructive,
						}));
						return toEndpointConfig(committed);
					}),

				testConnection: async (_args, ctx) => {
					const { result } = await withEndpointAuth(
						ctx,
						(auth, _stored, signal) => probePortainerConnection(auth, { signal }),
						async ({ health }, _stored, guard) => {
							await publishHealth(health, guard, ctx);
							clearOverviewCacheForThing(thing);
						},
					);
					return result;
				},
			};
		},
	});
});
