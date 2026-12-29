// Match the complete Usage v1 wire contract so Dream can report without depending on the Usage plugin.
import {
	arr,
	bool,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	opt,
	plugin,
	Server,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";

const usagePlugin = plugin("rcarmo.usage");

export const RETENTION_DAYS = 30;
export const MAX_SAFE_COUNT = Number.MAX_SAFE_INTEGER;

export const UsageScopeSchema = union([lit("instance"), lit("all")]);
export type UsageScope = Static<typeof UsageScopeSchema>;

export const UsageWindowDaysSchema = union([lit(7), lit(30)]);
export type UsageWindowDays = Static<typeof UsageWindowDaysSchema>;

export const UsageSourceBackendSchema = union([lit("local"), lit("victoriametrics"), lit("graphite")]);
export type UsageSourceBackend = Static<typeof UsageSourceBackendSchema>;

const NonNegativeCount = num({ min: 0, max: MAX_SAFE_COUNT });

export const TokenUsageSchema = obj({
	cache_complete: opt(bool()),
	input: NonNegativeCount,
	output: NonNegativeCount,
	cache_read: opt(NonNegativeCount),
	cache_write: opt(NonNegativeCount),
	reasoning: opt(NonNegativeCount),
	cache_write_1h: opt(NonNegativeCount),
	total: NonNegativeCount,
	cost: opt(NonNegativeCount),
});

export type TokenUsage = Static<typeof TokenUsageSchema>;

export const UsageDayBucketSchema = obj({
	day: str(),
	partial: bool(),
	observed: bool(),
	batches: int({ min: 0 }),
	cacheReportedBatches: int({ min: 0 }),
	input: NonNegativeCount,
	output: NonNegativeCount,
	cacheRead: NonNegativeCount,
	cacheWrite: NonNegativeCount,
	reasoning: NonNegativeCount,
	total: NonNegativeCount,
	promptTokens: NonNegativeCount,
	cost: NonNegativeCount,
	hitRatePercent: union([num(), nul()]),
	writeRatePercent: union([num(), nul()]),
});

export type UsageDayBucket = Static<typeof UsageDayBucketSchema>;

export const UsageModelSeriesSchema = obj({
	provider: str(),
	model: str(),
	batches: int({ min: 0 }),
	input: NonNegativeCount,
	output: NonNegativeCount,
	cacheRead: NonNegativeCount,
	cacheWrite: NonNegativeCount,
	reasoning: NonNegativeCount,
	total: NonNegativeCount,
	promptTokens: NonNegativeCount,
	cost: NonNegativeCount,
	hitRatePercent: union([num(), nul()]),
	dailyTokens: arr(NonNegativeCount, { min: 1, max: RETENTION_DAYS }),
});

export type UsageModelSeries = Static<typeof UsageModelSeriesSchema>;

export const UsageInstanceRouteSchema = obj({
	routeKey: str(),
	dailyTokens: arr(NonNegativeCount, { min: 1, max: RETENTION_DAYS }),
});

export const UsageInstanceSummarySchema = obj({
	id: str(),
	prefix: str(),
	instance: str(),
	batches: int({ min: 0 }),
	input: NonNegativeCount,
	output: NonNegativeCount,
	cacheRead: NonNegativeCount,
	cacheWrite: NonNegativeCount,
	total: NonNegativeCount,
	promptTokens: NonNegativeCount,
	cost: NonNegativeCount,
	hitRatePercent: union([num(), nul()]),
	observedDays: arr(bool(), { min: 1, max: RETENTION_DAYS }),
	dailyTokens: arr(NonNegativeCount, { min: 1, max: RETENTION_DAYS }),
	dailyHitRate: arr(union([num(), nul()]), { min: 1, max: RETENTION_DAYS }),
	byRoute: arr(UsageInstanceRouteSchema),
});

export type UsageInstanceSummary = Static<typeof UsageInstanceSummarySchema>;

export const UsageTotalsSchema = obj({
	batches: int({ min: 0 }),
	cacheReportedBatches: int({ min: 0 }),
	input: NonNegativeCount,
	output: NonNegativeCount,
	cacheRead: NonNegativeCount,
	cacheWrite: NonNegativeCount,
	reasoning: NonNegativeCount,
	total: NonNegativeCount,
	promptTokens: NonNegativeCount,
	cost: NonNegativeCount,
	hitRatePercent: union([num(), nul()]),
	writeRatePercent: union([num(), nul()]),
});

export type UsageTotals = Static<typeof UsageTotalsSchema>;

export const CacheRebillEventSchema = obj({
	id: str(),
	session: str(),
	conversation: str(),
	entryId: int({ min: 0 }),
	timestamp: int({ min: 0 }),
	provider: str(),
	model: str(),
	prevPromptTokens: NonNegativeCount,
	reBilledTokens: NonNegativeCount,
	cacheReadTokens: NonNegativeCount,
	estimatedExtraCost: NonNegativeCount,
});

export type CacheRebillEvent = Static<typeof CacheRebillEventSchema>;

export const UsageReportSchema = obj({
	scope: UsageScopeSchema,
	windowDays: UsageWindowDaysSchema,
	source: UsageSourceBackendSchema,
	remoteAvailable: bool(),
	remoteConfigured: bool(),
	remoteLabel: union([str(), nul()]),
	targetLabel: str(),
	startDate: str(),
	endDate: str(),
	generatedAt: str(),
	observedFirst: union([str(), nul()]),
	observedLast: union([str(), nul()]),
	days: arr(UsageDayBucketSchema, { min: 1, max: RETENTION_DAYS }),
	series: arr(UsageModelSeriesSchema),
	instances: arr(UsageInstanceSummarySchema),
	totals: UsageTotalsSchema,
	cacheRebills: arr(CacheRebillEventSchema),
});

export type UsageReport = Static<typeof UsageReportSchema>;

export const WorkerUsageCounterSchema = obj({
	id: str({ min: 1, max: 512 }),
	providerRef: str({ min: 1, max: 256 }),
	providerKind: opt(str({ min: 1, max: 256 })),
	providerName: opt(str({ min: 1, max: 256 })),
	model: str({ min: 1, max: 256 }),
	latestAt: opt(int({ min: 0 })),
	usage: TokenUsageSchema,
});

export type WorkerUsageCounter = Static<typeof WorkerUsageCounterSchema>;

export const WorkerUsageReportArgsSchema = obj({
	baseline: opt(bool()),
	counters: arr(WorkerUsageCounterSchema, { max: 512 }),
	rebills: opt(arr(CacheRebillEventSchema, { max: 128 })),
});

export type WorkerUsageReportArgs = Static<typeof WorkerUsageReportArgsSchema>;

export const SessionUsageFeed = usagePlugin.remote("session-feed", {
	version: 1,
	params: {},
	hostAddress: () => Server({}),
	admission: obj({ session: str() }),
	state: {
		epoch: int({ min: 0 }),
	},
	methods: {
		report: method(WorkerUsageReportArgsSchema),
		readLedger: method(
			obj({
				windowDays: opt(UsageWindowDaysSchema),
				sessionOnly: opt(bool()),
			}),
			UsageReportSchema,
		),
	},
});
