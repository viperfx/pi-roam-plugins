import {
	arr,
	int,
	method,
	nul,
	num,
	obj,
	oneOf,
	Server,
	type Static,
	str,
	union,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { REFRESH_SCALES, type RefreshScale } from "../../shared/resource-dashboard/refresh.ts";
import type { HydraId } from "./contract.ts";
import { hydraPlugin } from "./plugin.ts";

// Only bounded interval averages and path categories cross the server boundary.
const rate = union([num(), nul()]);
const Sample = obj({
	at: int(),
	last: int(),
	path: oneOf("direct", "relay"),
	rtt: num(),
	streams: num(),
	rx: rate,
	tx: rate,
	rxPackets: rate,
	txPackets: rate,
	lost: rate,
	window: num(),
});
export type Sample = Static<typeof Sample>;
export const Report = obj({
	path: oneOf("loading", "unavailable", "unpaired", "offline", "connecting", "direct", "relay"),
	samples: arr(Sample, { max: 168 }),
});
export type Report = Static<typeof Report>;
export const LinkMetrics = hydraPlugin.remote("metrics", {
	version: 2,
	params: {
		workspace: str<WorkspaceId>({ min: 1, max: 128 }),
		machine: str<HydraId>({ min: 1, max: 128 }),
		scale: oneOf(...REFRESH_SCALES),
	},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { report: Report },
	methods: { refresh: method(undefined, nul()) },
});
export const windows = {
	hour: { code: "H", step: 60, count: 60 },
	day: { code: "T", step: 900, count: 96 },
	week: { code: "W", step: 3600, count: 168 },
} as const;
export const counters = ["rtt", "streams", "rx", "tx", "rxPackets", "txPackets", "lost", "window"] as const;
export type Counter = (typeof counters)[number];

// Keep the same time axis on every card, including a disconnected link.
export function buckets(samples: readonly Sample[], scale: RefreshScale, now: number) {
	const { step, count } = windows[scale];
	const end = Math.floor(now / step) * step;
	const byTime = new Map(samples.map((s) => [s.at, s]));
	const times = Array.from({ length: count }, (_, i) => end - (count - 1 - i) * step);
	return { times, points: times.map((t) => byTime.get(t)) };
}
