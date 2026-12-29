import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	arr,
	BACKGROUND_CONTEXT,
	bytes,
	type Context,
	type Ctx,
	type FacetHost,
	invalid,
	type JobHandle,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	type Plugin,
	type Reference,
	type Self,
	type Static,
	str,
	ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import { MAX_SECRET_VALUE_BYTES, Secrets } from "@earendil-works/pi-roam/v1/server/secrets";

const Token = union([str(), nul()]);
const ExpectedEdit = {
	connectionRevision: Token,
	credentialWriteFence: Token,
	previous: Token,
};
const RetirementArgs = obj({ thing: ThingId, ...ExpectedEdit, candidate: Token });
type RetirementArgs = Static<typeof RetirementArgs>;

export type CredentialRecord = {
	readonly baseUrl: string;
	readonly connectionRevision: string | null;
	readonly credentialWriteFence: string | null;
	readonly secretToken: string | null;
};

// A fresh handle can be installed only by the edit that prepared it. If that
// edit could still commit, change its CAS fence before any removal is attempted.
export function planCredentialRetirement(
	current: CredentialRecord,
	edit: Omit<RetirementArgs, "thing">,
): { readonly closeEdit: boolean; readonly remove: string[] } {
	return {
		closeEdit:
			current.connectionRevision === edit.connectionRevision &&
			current.credentialWriteFence === edit.credentialWriteFence,
		remove: [...new Set([edit.previous, edit.candidate])].filter(
			(token): token is string => token !== null && token !== current.secretToken,
		),
	};
}

export function serveCredentialCleanup<Record extends CredentialRecord>(
	host: FacetHost<PiRoamPrincipal>,
	owner: Plugin<string>,
	recordAt: (
		self: Self<PiRoamPrincipal>,
		thing: ThingId,
	) => { update(fn: (record: Record) => Record, ctx: Ctx<PiRoamPrincipal>): Promise<null> },
	edit: <T>(thing: ThingId, signal: AbortSignal | undefined, fn: () => Promise<T>) => Promise<T>,
	put: (secrets: Reference<typeof Secrets>, thing: ThingId, value: Uint8Array, ctx: Context) => Promise<string>,
) {
	const Retirement = owner.job("retire-credential", {
		version: 1,
		args: RetirementArgs,
		result: nul(),
		persist: { resume: "rerun" },
	});
	const Claim = owner.local("credential-cleanup-claim", {
		version: 1,
		params: { thing: ThingId },
		members: { unused: method(obj({ ...ExpectedEdit, candidate: Token }), arr(str())) },
	});
	// Empty params make this a host-lifetime object. Chord starts its persistent job at load.
	const Maintenance = owner.local("credential-maintenance", {
		version: 1,
		params: {},
		members: {
			prepare: method(
				obj({ thing: ThingId, ...ExpectedEdit, raw: opt(bytes({ max: MAX_SECRET_VALUE_BYTES })) }),
				Token,
			),
		},
	});

	host.serve(Claim, ({ thing }, self) => {
		const record = recordAt(self, thing);
		return {
			unused: async (args, ctx) => {
				const fence = randomUUID();
				const missing = new Error("Saved connection record is retired.");
				let unused: string[] = [];
				try {
					await record.update((current) => {
						// The Thing's retirement owns all removal in this case. Don't create a new record.
						if (!current.baseUrl) throw missing;
						const decision = planCredentialRetirement(current, args);
						unused = decision.remove;
						return decision.closeEdit ? { ...current, credentialWriteFence: fence } : current;
					}, ctx);
				} catch (error) {
					if (error === missing) return [];
					throw error;
				}
				return unused;
			},
		};
	});

	host.serve(Maintenance, (_params, self) => {
		const secrets = self.get(Secrets, {});
		// Keep durable admissions available for revocation even during a vault outage,
		// but run only one reconciliation pass at a time for this plugin.
		let passLine = Promise.resolve();
		const onePass = async (fn: () => Promise<void>) => {
			const result = passLine.then(fn);
			passLine = result.catch(() => undefined);
			return result;
		};
		const job: JobHandle<RetirementArgs, null, undefined> = self.job(Retirement, {
			run: async ({ thing, ...args }, ctx) => {
				for (let retryMs = 1000; ; retryMs = Math.min(60_000, retryMs * 2)) {
					ctx.abortSignal?.throwIfAborted();
					try {
						await onePass(() =>
							edit(thing, ctx.abortSignal, async () => {
								const claim = await ctx.get(Claim, { thing });
								try {
									// A failed or inconclusive CAS removes nothing. Vault remove returns
									// normally for an absent binding, including after a replay.
									for (const token of await claim.unused(args, ctx))
										await secrets.remove({ thing, token }, ctx);
								} finally {
									claim.release();
								}
							}),
						);
						return null;
					} catch {
						await delay(retryMs, undefined, { signal: ctx.abortSignal, ref: false });
					}
				}
			},
			finish: (outcome, tx) => {
				if (outcome.kind === "failed" && outcome.error.kind === "restart_limit") {
					void tx.start(job, outcome.args);
				}
			},
		});
		return {
			prepare: async ({ thing, raw, ...expected }, ctx) => {
				let candidate: string | null = null;
				try {
					if (raw !== undefined) candidate = await put(secrets, thing, raw, ctx);
					if (candidate !== null || expected.previous !== null) {
						await job.start({ thing, ...expected, candidate }, ctx);
					}
					return candidate;
				} catch {
					// No edit can install a handle that prepare did not return. If persistence
					// failed, try removing that exact handle before answering the edit.
					if (candidate !== null) {
						await secrets.remove({ thing, token: candidate }, BACKGROUND_CONTEXT).catch(() => undefined);
					}
					throw invalid("args", "Pi could not prepare the credential update. Try again.");
				} finally {
					raw?.fill(0);
				}
			},
		};
	});
	return Maintenance;
}
