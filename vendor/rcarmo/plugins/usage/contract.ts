// Shared schemas, constants, preferences, and contracts for `rcarmo.usage` (#5).

import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import {
	type CacheRebillEvent,
	type TokenUsage,
	UsageDayBucketSchema,
	type UsageReport,
	UsageReportSchema,
	type UsageScope,
	UsageScopeSchema,
	type UsageSourceBackend,
	UsageSourceBackendSchema,
	UsageTotalsSchema,
	type UsageWindowDays,
	UsageWindowDaysSchema,
} from "../../shared/usage-contract.ts";
import { usagePlugin } from "./plugin.ts";

export {
	type CacheRebillEvent,
	CacheRebillEventSchema,
	MAX_SAFE_COUNT,
	RETENTION_DAYS,
	type TokenUsage,
	TokenUsageSchema,
	type UsageDayBucket,
	UsageDayBucketSchema,
	UsageInstanceRouteSchema,
	type UsageInstanceSummary,
	UsageInstanceSummarySchema,
	type UsageModelSeries,
	UsageModelSeriesSchema,
	type UsageReport,
	UsageReportSchema,
	type UsageScope,
	UsageScopeSchema,
	type UsageSourceBackend,
	UsageSourceBackendSchema,
	type UsageTotals,
	UsageTotalsSchema,
	type UsageWindowDays,
	UsageWindowDaysSchema,
} from "../../shared/usage-contract.ts";
export { messages } from "./messages.ts";
export const DEFAULT_WINDOW_DAYS = 7;
export const DAY_MS = 86_400_000;
export const LEGACY_TELEMETRY_PANE_PREF_KEY = "rcarmo.telemetry.telemetry-pane";

/** Personal preference toggling whether Usage appears in session `+` menus and the command palette. */
export const UsagePanePreference = usagePlugin.preference<boolean>("usage-pane", {
	version: 1,
	schema: bool(),
	default: true,
});

export const UsageLiveStatusSchema = obj({
	revision: int({ min: 0 }),
	remoteAvailable: bool(),
	remoteConfigured: bool(),
	remoteLabel: union([str(), nul()]),
});

export type UsageLiveStatus = Static<typeof UsageLiveStatusSchema>;

export const UsageAdmin = usagePlugin.remote("admin", {
	version: 1,
	params: {},
	hostAddress: () => Server({}),
	admission: obj({}),
	state: {
		status: UsageLiveStatusSchema,
	},
	methods: {
		queryUsage: method(
			obj({
				scope: UsageScopeSchema,
				windowDays: UsageWindowDaysSchema,
				session: opt(str({ min: 1, max: 200 })),
			}),
			UsageReportSchema,
		),
	},
});

const usageDate = str({ min: 10, max: 10, pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
export const FleetUsageArgs = obj({ windowDays: UsageWindowDaysSchema });
export const FleetUsageReport = obj({
	source: UsageSourceBackendSchema,
	windowDays: UsageWindowDaysSchema,
	startDate: usageDate,
	endDate: usageDate,
	days: arr(UsageDayBucketSchema, { min: 1, max: 30 }),
	totals: UsageTotalsSchema,
});
export const UsageFleet = usagePlugin.remote("fleet", {
	version: 1,
	params: {},
	hostAddress: () => Server({}),
	admission: obj({}),
	state: {},
	methods: { report: method(FleetUsageArgs, FleetUsageReport) },
});

// A live request, not saved layout state. Reopening later cannot replay a close.
export const UsagePaneCloseEvent = obj({});

export const UsagePaneClose = usagePlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: UsagePaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});

/** Returns `windowDays` ordered UTC `YYYY-MM-DD` date keys ending on `now`'s UTC date. */
export function utcWindowDays(now: number, windowDays: UsageWindowDays = DEFAULT_WINDOW_DAYS): string[] {
	const endMidnight = Math.floor(now / DAY_MS) * DAY_MS;
	const startMidnight = endMidnight - (windowDays - 1) * DAY_MS;
	const days: string[] = [];
	for (let t = startMidnight; t <= endMidnight; t += DAY_MS) {
		days.push(new Date(t).toISOString().slice(0, 10));
	}
	return days;
}

export function emptyUsageReport(options?: {
	readonly now?: number;
	readonly scope?: UsageScope;
	readonly windowDays?: UsageWindowDays;
	readonly source?: UsageSourceBackend;
	readonly remoteAvailable?: boolean;
	readonly remoteConfigured?: boolean;
	readonly remoteLabel?: string | null;
	readonly targetLabel?: string;
}): UsageReport {
	const now = options?.now ?? Date.now();
	const windowDays = options?.windowDays ?? DEFAULT_WINDOW_DAYS;
	const dayKeys = utcWindowDays(now, windowDays);
	const today = dayKeys[dayKeys.length - 1]!;
	return {
		scope: options?.scope ?? "instance",
		windowDays,
		source: options?.source ?? "local",
		remoteAvailable: options?.remoteAvailable ?? false,
		remoteConfigured: options?.remoteConfigured ?? false,
		remoteLabel: options?.remoteLabel ?? null,
		targetLabel: options?.targetLabel ?? "This instance",
		startDate: dayKeys[0]!,
		endDate: today,
		generatedAt: new Date(now).toISOString(),
		observedFirst: null,
		observedLast: null,
		days: dayKeys.map((day) => ({
			day,
			partial: day === today,
			observed: false,
			batches: 0,
			cacheReportedBatches: 0,
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			reasoning: 0,
			total: 0,
			promptTokens: 0,
			cost: 0,
			hitRatePercent: null,
			writeRatePercent: null,
		})),
		series: [],
		instances: [],
		totals: {
			batches: 0,
			cacheReportedBatches: 0,
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			reasoning: 0,
			total: 0,
			promptTokens: 0,
			cost: 0,
			hitRatePercent: null,
			writeRatePercent: null,
		},
		cacheRebills: [],
	};
}

/** Normalises one slug segment to lower-case `[a-z0-9_-]` bounded to 128 characters. */
export function normalizeUsageSlug(value: string): string {
	return (
		value
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "_")
			.replace(/^_+|_+$/g, "")
			.slice(0, 128) || "unknown"
	);
}

/** Cache hit/write percentages require complete prompt counters across contributing records. */
export function cacheUsageComplete(usage: TokenUsage): boolean {
	return usage.cache_complete !== false && usage.cache_read !== undefined && usage.cache_write !== undefined;
}

export const ACCOUNTING_FIELDS = [
	"input",
	"output",
	"cache_read",
	"cache_write",
	"reasoning",
	"total",
	"cache_write_1h",
	"cost",
] as const;

export function counterDelta(next: TokenUsage, previous: TokenUsage): TokenUsage {
	const out: Record<string, unknown> = {
		input: Math.max(0, next.input - previous.input),
		output: Math.max(0, next.output - previous.output),
		total: Math.max(0, next.total - previous.total),
	};
	for (const key of ["cache_read", "cache_write", "reasoning", "cache_write_1h", "cost"] as const) {
		if (next[key] !== undefined || previous[key] !== undefined) {
			out[key] = Math.max(0, (next[key] ?? 0) - (previous[key] ?? 0));
		}
	}
	if (next.cache_complete !== undefined) {
		out.cache_complete = next.cache_complete;
	}
	return out as TokenUsage;
}

/** Pure detector for material prompt-cache misses (`Cache re-billed`) across consecutive assistant requests. */
export interface ConsecutiveAssistantSample {
	readonly entryId: number;
	readonly timestamp: number;
	readonly provider: string;
	readonly model: string;
	readonly input: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly inputCostUsd: number;
}

export const CACHE_TTL_WINDOW_MS = 5 * 60_000;
export const MIN_PREV_PROMPT_FOR_REBILL = 4_096;

export function detectPromptCacheRebills(
	session: string,
	conversation: string,
	samples: readonly ConsecutiveAssistantSample[],
): CacheRebillEvent[] {
	const events: CacheRebillEvent[] = [];
	let prevByRoute = new Map<string, ConsecutiveAssistantSample>();

	for (const cur of samples) {
		const routeKey = `${cur.provider}/${cur.model}`;
		const prev = prevByRoute.get(routeKey);
		const curPrompt = cur.input + cur.cacheRead + cur.cacheWrite;

		if (prev) {
			const prevPrompt = prev.input + prev.cacheRead + prev.cacheWrite;
			const elapsedMs = cur.timestamp - prev.timestamp;
			const uncachedNow = cur.input + cur.cacheWrite;
			// Within active cache TTL (`<= 5 min`), if prior prompt had >= 4k tokens and >= 50% of it was re-billed uncached
			// while cacheRead dropped below 25% of prior prompt, flag a material `Cache re-billed` diagnostic.
			if (
				elapsedMs >= 0 &&
				elapsedMs <= CACHE_TTL_WINDOW_MS &&
				prevPrompt >= MIN_PREV_PROMPT_FOR_REBILL &&
				uncachedNow >= Math.max(2_048, prevPrompt * 0.5) &&
				cur.cacheRead < prevPrompt * 0.25 &&
				curPrompt >= prevPrompt * 0.6
			) {
				const reBilledTokens = Math.min(uncachedNow, Math.max(0, prevPrompt - cur.cacheRead));
				const perUncachedTokenCost = uncachedNow > 0 && cur.inputCostUsd > 0 ? cur.inputCostUsd / uncachedNow : 0;
				// Typical prompt cache discount is ~90%, so ~90% of the uncached re-bill cost was avoidable.
				const estimatedExtraCost = Number((reBilledTokens * perUncachedTokenCost * 0.9).toFixed(6));
				events.push({
					id: `${session}:${conversation}:${cur.entryId}`,
					session,
					conversation,
					entryId: cur.entryId,
					timestamp: cur.timestamp,
					provider: cur.provider,
					model: cur.model,
					prevPromptTokens: prevPrompt,
					reBilledTokens,
					cacheReadTokens: cur.cacheRead,
					estimatedExtraCost,
				});
			}
		}

		prevByRoute = new Map(prevByRoute);
		prevByRoute.set(routeKey, cur);
	}

	return events;
}
