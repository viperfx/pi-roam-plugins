import {
	arr,
	bool,
	int,
	method,
	nul,
	obj,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	whileFollowed,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { subscriptionsPlugin } from "./plugin.ts";

export const MODEL_USAGE_BARS = 32;
export const MODEL_USAGE_WINDOW_MS = 12 * 60 * 60 * 1000;
const params = { session: SessionId, conversation: ConversationKey };
const selection = obj({ provider: ProviderId, model: str({ min: 1, max: 512 }) });
const histogram = obj({
	start: int({ min: 0 }),
	end: int({ min: 0 }),
	bars: arr(obj({ total: int({ min: 0 }), cacheRead: int({ min: 0 }) }), { min: 1, max: MODEL_USAGE_BARS }),
	total: int({ min: 0 }),
});
const stretch = obj({
	histogram: union([histogram, nul()]),
	partial: bool(),
	// Relative to the worker's clock, so a remote worker need not share the browser's wall clock.
	refreshAfterMs: union([int({ min: 1000, max: MODEL_USAGE_WINDOW_MS }), nul()]),
});
export type ModelUsageHistogram = Static<typeof histogram>;
export type ModelUsageStretch = Static<typeof stretch>;

const contract = {
	version: 3,
	params,
	admission: obj({}),
	state: { revision: whileFollowed(int({ min: 0 })) },
	methods: { stretch: method(selection, union([stretch, nul()])) },
};

// The page reads the small numeric result from the owner- and session-admitted server object.
export const SubscriptionsModelUsage = subscriptionsPlugin.remote(
	"model-usage",
	{ ...contract, hostAddress: () => Server() },
	{ linger: false },
);

// Only the server bridges to the conversation's worker. No transcript or usage tool is exposed here.
export const SubscriptionsModelUsageWorker = subscriptionsPlugin.remote(
	"model-usage-worker",
	{ ...contract, hostAddress: ({ session }) => Session({ session }) },
	{ linger: false },
);
