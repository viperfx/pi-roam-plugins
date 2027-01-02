// Pure meta-provider logic: config normalization, supported upstream kinds, whitelist
// enforcement and masking sets. No host imports beyond types, so it is unit-testable
// and shared by the server, worker and web facets.
import type { ModelId, ModelInfo, ProviderId } from "@earendil-works/pi-roam/v1/providers";
import {
	MAX_MODEL_ALLOWLIST_ITEMS,
	MAX_MODEL_LABEL_LENGTH,
	type ModelAllowlistItem,
	normalizeModelAllowlistConfig,
} from "../../shared/model-allowlist/model-allowlist.ts";

export { MAX_MODEL_ALLOWLIST_ITEMS };

/** This plugin's kind name; wrapping it (itself or another steward) is refused. */
export const STEWARD_KIND = "rcarmo.steward.models";

/**
 * Environment marker `authorize` adds so the worker facet knows which steward
 * to proxy through. It carries only the steward thing id, never a credential
 * or the upstream identity; the upstream call runs server-side.
 */
export const STEWARD_THING_ENV = "RCARMO_STEWARD_THING";
export const AUTO_MODEL_ID = "auto" as ModelId;

/** One whitelisted model: the upstream model id, with display snapshots (PowerToys parity). */
export type WhitelistItem = {
	readonly model: ModelId;
	readonly modelName?: string | undefined;
};

/**
 * A steward's configuration, stored on the thing in its place (folder scope):
 * the upstream provider thing it wraps and the whitelist of its models it exposes.
 * An empty whitelist grants no direct model access. Auto uses the separate routed pool.
 */
export type StewardConfig = {
	readonly upstream: ProviderId | "";
	readonly upstreamName: string;
	readonly upstreamKind: string;
	readonly providerType: string;
	readonly whitelist: WhitelistItem[];
	/** Missing follows the direct whitelist; an explicitly empty list never routes. */
	readonly routedModels?: WhitelistItem[] | undefined;
	readonly routerEnabled: boolean;
	/** Routed ids least to most powerful; first is the failure fallback. */
	readonly order: ModelId[];
	/** Cheap classifier model id (upstream id; need not be whitelisted, never listed). Empty: heuristics only. */
	readonly routerModel: string;
	/** Fallback on routing failure; empty means least powerful (the default). */
	readonly fallbackModel: string;
	readonly revision: number;
	readonly updatedAt: number;
};

export const EMPTY_CONFIG: StewardConfig = {
	upstream: "",
	upstreamName: "",
	upstreamKind: "",
	providerType: "",
	whitelist: [],
	routerEnabled: false,
	order: [],
	routerModel: "",
	fallbackModel: "",
	revision: 0,
	updatedAt: 0,
};

function label(value: unknown): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	// Slice on code points so a cap never splits a surrogate pair.
	return [...trimmed].slice(0, MAX_MODEL_LABEL_LENGTH).join("");
}

function normalizeList(raw: unknown, upstream: ProviderId | ""): WhitelistItem[] {
	if (!upstream || !Array.isArray(raw)) return [];
	const models = raw.flatMap((item) => {
		if (item === null || typeof item !== "object") return [];
		const { model, modelName } = item as Record<string, unknown>;
		if (typeof model !== "string" || model.trim() === AUTO_MODEL_ID) return [];
		return [{ provider: upstream, model, modelName }];
	});
	return normalizeModelAllowlistConfig({ enabled: true, models }).models.map((item: ModelAllowlistItem) => ({
		model: item.model,
		...(item.modelName !== undefined ? { modelName: item.modelName } : {}),
	}));
}

/** Normalizes stored/input config. A missing pool preserves the previous Auto behaviour and approval. */
export function normalizeStewardConfig(input: unknown): StewardConfig {
	if (input === null || typeof input !== "object") return { ...EMPTY_CONFIG, whitelist: [], order: [] };
	const rec = input as Record<string, unknown>;
	const upstream = typeof rec.upstream === "string" ? (rec.upstream.trim() as ProviderId) : ("" as ProviderId);
	const whitelist = normalizeList(rec.whitelist, upstream);
	const routedModels = rec.routedModels === undefined ? undefined : normalizeList(rec.routedModels, upstream);
	const pool = effectiveRoutedModels({ whitelist, routedModels });
	const orderRaw = Array.isArray(rec.order) ? rec.order : [];
	const allowed = new Set(pool.map((i) => i.model as string));
	const order: ModelId[] = [];
	for (const rawId of orderRaw) {
		const id = typeof rawId === "string" ? rawId.trim() : "";
		if (id && allowed.has(id) && !order.includes(id as ModelId)) order.push(id as ModelId);
	}
	for (const item of pool) if (!order.includes(item.model)) order.push(item.model);
	return {
		upstream,
		upstreamName: label(rec.upstreamName),
		upstreamKind: label(rec.upstreamKind),
		providerType: label(rec.providerType),
		whitelist,
		...(routedModels === undefined ? {} : { routedModels }),
		routerEnabled: rec.routerEnabled === true,
		order,
		routerModel:
			typeof rec.routerModel === "string" && rec.routerModel.trim() !== AUTO_MODEL_ID
				? rec.routerModel.trim().slice(0, 256)
				: "",
		fallbackModel:
			typeof rec.fallbackModel === "string" && allowed.has(rec.fallbackModel.trim()) ? rec.fallbackModel.trim() : "",
		revision:
			typeof rec.revision === "number" && Number.isFinite(rec.revision)
				? Math.min(2_147_483_646, Math.max(0, Math.trunc(rec.revision)))
				: 0,
		updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? Math.max(0, rec.updatedAt) : 0,
	};
}

export function effectiveRoutedModels(
	config: Pick<StewardConfig, "whitelist" | "routedModels">,
): readonly WhitelistItem[] {
	return config.routedModels ?? config.whitelist;
}

export function autoEnabled(config: StewardConfig): boolean {
	return Boolean(config.upstream && config.routerEnabled && effectiveRoutedModels(config).length);
}

/** Whether Auto may use this model. This never grants direct selection. */
export function isRoutedModel(config: StewardConfig, model: ModelId): boolean {
	return autoEnabled(config) && effectiveRoutedModels(config).some((item) => item.model === model);
}

export function offeredRoutedModels(config: StewardConfig, upstreamModels: readonly ModelInfo[]): ModelInfo[] {
	if (!autoEnabled(config)) return [];
	const allowed = new Set(effectiveRoutedModels(config).map((item) => item.model));
	return upstreamModels.filter((info) => allowed.has(info.model));
}

/** Whitelisted model ids as a set, for enforcement checks. */
export function whitelistIds(config: StewardConfig): ReadonlySet<ModelId> {
	return new Set(config.whitelist.map((item) => item.model));
}

/** Whether `model` may be listed and used through this steward. Empty whitelist: nothing. */
export function isExposed(config: StewardConfig, model: ModelId): boolean {
	return config.upstream !== "" && whitelistIds(config).has(model);
}

/** Upstream models filtered to the whitelist, in upstream order. Empty whitelist: none. */
export function exposedModels(config: StewardConfig, upstreamModels: readonly ModelInfo[]): ModelInfo[] {
	if (config.upstream === "") return [];
	const allowed = whitelistIds(config);
	return upstreamModels.filter((info) => allowed.has(info.model));
}

/** What a steward masks, for the Subscriptions hook and Settings. */
export type Masking = {
	readonly exposed: ModelId[];
	readonly masked: ModelId[];
	/** Whitelisted ids the upstream no longer offers (kept in config, PowerToys parity). */
	readonly unavailable: ModelId[];
};

/**
 * Exposed vs masked sets against the upstream catalog now. With no upstream catalog
 * (unavailable/unconfigured), every whitelisted id is `unavailable` and nothing is
 * claimed masked.
 */
export function maskingOf(config: StewardConfig, upstreamModels: readonly ModelInfo[] | undefined): Masking {
	const allowed = whitelistIds(config);
	if (upstreamModels === undefined) {
		return { exposed: [], masked: [], unavailable: config.whitelist.map((item) => item.model) };
	}
	const offered = new Set(upstreamModels.map((info) => info.model));
	const unique = (ids: ModelId[]) => [...new Set(ids)];
	return {
		exposed: unique(upstreamModels.filter((info) => allowed.has(info.model)).map((info) => info.model)),
		masked: unique(upstreamModels.filter((info) => !allowed.has(info.model)).map((info) => info.model)),
		unavailable: config.whitelist.filter((item) => !offered.has(item.model)).map((item) => item.model),
	};
}
