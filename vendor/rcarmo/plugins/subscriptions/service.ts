// Per-account subscription caching, in-flight deduplication, Retry-After backoff, and secret redaction.

import { createHash } from "node:crypto";
import type { KindName } from "@earendil-works/pi-roam/v1";
import type { ModelProviderInfo, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import {
	boundedUsageFetcher,
	type Fetcher,
	fetchAnthropicSubscriptionUsage,
	fetchCodexSubscriptionUsage,
	fetchDeepSeekUsage,
	fetchGitHubCopilotSubscriptionUsage,
	fetchMistralSubscriptionUsage,
	fetchMoonshotUsage,
	fetchOpenCodeGoSubscriptionUsage,
	fetchOpenRouterUsage,
	fetchRadiusUsage,
	fetchXaiSubscriptionUsage,
} from "./adapters.ts";
import type { SubscriptionAccount, SubscriptionProvider, SubscriptionUsage } from "./contract.ts";
import { SubscriptionAccessError, SubscriptionUsageError } from "./window-math.ts";

interface AccountIdentity {
	readonly providerId: ProviderId;
	readonly thingKind?: KindName | undefined;
	readonly accountName: string;
}

interface ResolvedSubscriptionCredential extends AccountIdentity {
	readonly provider: Exclude<SubscriptionProvider, "openai">;
	readonly token: string;
	readonly accountId?: string | undefined;
	readonly enterpriseUrl?: string | undefined;
	readonly gatewayUrl?: string | undefined;
	readonly gateway?: string | undefined;
}

export type ResolvedSubscriptionAccount =
	| ResolvedSubscriptionCredential
	| (AccountIdentity & { readonly provider: "openai"; readonly status: ModelProviderInfo["status"] });

export interface SubscriptionServiceOptions {
	readonly listAccounts?: () => Promise<readonly ResolvedSubscriptionAccount[]>;
	readonly fetcher?: Fetcher | undefined;
	readonly now?: (() => number) | undefined;
	/** Extra billing reads and fields belong to the owner UI service only. */
	readonly billingDetails?: boolean;
	readonly redact?: ((text: string, secret: string) => string) | undefined;
}

function defaultRedact(text: string, secret: string): string {
	return (secret === "" ? text : text.replaceAll(secret, "[redacted]"))
		.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
		.replace(/token\s+\S+/gi, "token [redacted]");
}

// Copy only public account fields. A resolved credential can also contain a bearer token.
function accountIdentity(cred: ResolvedSubscriptionAccount) {
	return {
		providerId: cred.providerId,
		...(cred.thingKind !== undefined ? { thingKind: cred.thingKind } : {}),
		accountName: cred.accountName,
		provider: cred.provider,
	};
}

function credentialDigest(cred: ResolvedSubscriptionCredential): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				cred.provider,
				cred.token,
				cred.accountId ?? "",
				cred.enterpriseUrl ?? "",
				cred.gatewayUrl ?? null,
				cred.gateway ?? null,
			]),
		)
		.digest("hex");
}

async function queryProvider(
	cred: ResolvedSubscriptionCredential,
	fetchUsage: Fetcher,
	billingDetails: boolean,
	now: () => number,
): Promise<SubscriptionUsage> {
	switch (cred.provider) {
		case "anthropic":
			return fetchAnthropicSubscriptionUsage(cred.token, fetchUsage);
		case "openai-codex":
			return fetchCodexSubscriptionUsage(cred.token, fetchUsage, cred.accountId, { billingDetails, now });
		case "github-copilot":
			return fetchGitHubCopilotSubscriptionUsage(cred.token, fetchUsage, cred.enterpriseUrl);
		case "opencode-go":
			return fetchOpenCodeGoSubscriptionUsage(cred.token, fetchUsage);
		case "radius":
			return fetchRadiusUsage(cred.token, fetchUsage, cred.gatewayUrl, cred.gateway);
		case "xai":
			return fetchXaiSubscriptionUsage(cred.token, fetchUsage);
		case "openrouter":
			return fetchOpenRouterUsage(cred.token, fetchUsage);
		case "deepseek":
			return fetchDeepSeekUsage(cred.token, fetchUsage);
		case "mistral":
			return fetchMistralSubscriptionUsage(cred.token, fetchUsage, { billingDetails });
		case "moonshotai":
			return fetchMoonshotUsage(cred.token, fetchUsage, "global");
		case "moonshotai-cn":
			return fetchMoonshotUsage(cred.token, fetchUsage, "cn");
	}
}

interface UsageAccess {
	readonly allows: (provider: ProviderId) => boolean;
	readonly signal?: AbortSignal | undefined;
}

export type SubscriptionService = ReturnType<typeof createSubscriptionService>;

export function createSubscriptionService(options: SubscriptionServiceOptions) {
	const fetchUsage = boundedUsageFetcher(options.fetcher ?? fetch);
	const now = options.now ?? Date.now;
	const redact = options.redact ?? defaultRedact;

	const cache = new Map<
		ProviderId,
		{
			readonly key: string;
			readonly next: number;
			readonly manual: number;
			readonly account: SubscriptionAccount;
		}
	>();
	const pending = new Map<
		ProviderId,
		{ key: string; signal?: AbortSignal | undefined; result: Promise<SubscriptionAccount | null> }
	>();

	async function refreshOne(
		cred: ResolvedSubscriptionCredential,
		manual: boolean,
		recheckKey: () => Promise<string | null>,
		access: UsageAccess | undefined,
	): Promise<SubscriptionAccount | null> {
		if (access && !access.allows(cred.providerId)) return null;
		const key = credentialDigest(cred);
		let cached = cache.get(cred.providerId);
		if (cached?.key !== key) {
			cache.delete(cred.providerId);
			cached = undefined;
		}
		if (cached && now() < (manual ? cached.manual : cached.next)) {
			const sameMeta =
				cached.account.accountName === cred.accountName && cached.account.thingKind === cred.thingKind;
			return sameMeta
				? cached.account
				: {
						...cached.account,
						accountName: cred.accountName,
						...(cred.thingKind !== undefined ? { thingKind: cred.thingKind } : {}),
					};
		}

		let account: SubscriptionAccount;
		let retryMs = 0;
		try {
			const scopedFetch: Fetcher = access
				? (url, init) => {
						if (!access.allows(cred.providerId)) throw new Error("Provider no longer available in this scope");
						const signals = [init.signal, access.signal].filter((s): s is AbortSignal => s != null);
						return fetchUsage(url, signals.length ? { ...init, signal: AbortSignal.any(signals) } : init);
					}
				: fetchUsage;
			const usage = await queryProvider(cred, scopedFetch, options.billingDetails === true, now);
			account = {
				...accountIdentity(cred),
				usage,
				stale: false,
				error: null,
			};
		} catch (err) {
			if (err instanceof SubscriptionUsageError) {
				retryMs = (err.retryAfterSeconds ?? 0) * 1000;
			}
			const rawMessage = err instanceof SubscriptionUsageError ? err.message : "Unable to check subscriptions.";
			const refused = err instanceof SubscriptionAccessError;
			// Invalidate even if the request loses its Use grant or credential before publication.
			if (refused && cache.get(cred.providerId)?.key === key) cache.delete(cred.providerId);
			const lastReading = refused ? null : (cached?.account.usage ?? null);
			account = {
				...accountIdentity(cred),
				usage: lastReading,
				stale: lastReading !== null,
				error: redact(rawMessage, cred.token),
			};
		}

		if ((await recheckKey()) !== key || (access && !access.allows(cred.providerId))) return null;

		const cooldown = Math.max(cred.provider === "anthropic" ? 60_000 : 15_000, retryMs);
		const at = now();
		const resetDates = [
			...(account.usage?.windows.map((w) => w.resetsAt) ?? []),
			...(account.usage?.resets?.expiries ?? []),
		];
		const upcoming = resetDates.flatMap((date) => {
			const reset = Date.parse(date ?? "");
			return reset > at ? [reset - at] : [];
		});
		const autoTtl = upcoming.length > 0 ? Math.min(300_000, ...upcoming) : 300_000;
		cache.set(cred.providerId, {
			key,
			next: at + Math.max(autoTtl, cooldown),
			manual: at + cooldown,
			account,
		});
		return account;
	}

	async function readOne(
		cred: ResolvedSubscriptionAccount,
		manual: boolean,
		recheckKey: () => Promise<string | null>,
		access: UsageAccess | undefined,
	): Promise<SubscriptionAccount | null> {
		if (access && !access.allows(cred.providerId)) return null;
		if (cred.provider === "openai") {
			return {
				...accountIdentity(cred),
				usage: null,
				stale: false,
				error: cred.status === "signInAgain" ? "Sign in to OpenAI again with ChatGPT." : null,
			};
		}
		const key = credentialDigest(cred);
		const inFlight = pending.get(cred.providerId);
		if (inFlight?.key === key && !inFlight.signal?.aborted) return inFlight.result;
		const result = refreshOne(cred, manual, recheckKey, access)
			.catch(() => null)
			.finally(() => {
				if (pending.get(cred.providerId)?.result === result) pending.delete(cred.providerId);
			});
		pending.set(cred.providerId, { key, signal: access?.signal, result });
		return result;
	}

	return async (
		filterProviderId?: ProviderId | undefined,
		manual = false,
		listOverride?: () => Promise<readonly ResolvedSubscriptionAccount[]>,
		access?: UsageAccess,
	): Promise<SubscriptionAccount[]> => {
		const listFn = listOverride ?? options.listAccounts ?? (() => Promise.resolve([]));
		const discovered = await listFn();
		const byId = new Map(discovered.map((c) => [c.providerId, c]));
		for (const id of cache.keys()) {
			if ((filterProviderId === undefined || id === filterProviderId) && !byId.has(id)) cache.delete(id);
		}
		const targets =
			filterProviderId !== undefined ? discovered.filter((c) => c.providerId === filterProviderId) : discovered;

		const settled = await Promise.all(
			targets.map((cred) =>
				readOne(
					cred,
					manual,
					async () => {
						const latest = (await listFn()).find((c) => c.providerId === cred.providerId);
						return latest && latest.provider !== "openai" ? credentialDigest(latest) : null;
					},
					access,
				),
			),
		);
		return settled.filter((item): item is SubscriptionAccount => item !== null);
	};
}
