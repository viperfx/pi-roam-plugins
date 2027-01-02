// The steward kind (`rcarmo.steward.models`): a model provider thing
// living in a place, wrapping an upstream provider thing and exposing only a
// selection of its models there. Configuration is stored
// on the thing, so it is folder-scoped; hiding the upstream in that place is the
// host's Disable here on the upstream thing.
import {
	arr,
	bool,
	EpochMs,
	editor,
	int,
	method,
	obj,
	oneOf,
	opt,
	Server,
	type Static,
	str,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { ModelId, ModelProvider, ProviderId, ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { MAX_MODEL_ALLOWLIST_ITEMS, MAX_MODEL_LABEL_LENGTH } from "../../shared/model-allowlist/model-allowlist.ts";
import { messages } from "./messages.ts";
import { stewardPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** One whitelisted model on the wire: upstream model id + display snapshot. */
export const WhitelistItem = obj({
	model: ModelId,
	modelName: opt(str({ max: MAX_MODEL_LABEL_LENGTH })),
});
export type WhitelistItem = Static<typeof WhitelistItem>;

/**
 * A person's Settings configuration, gated by Configure. The upstream ID is
 * empty while unconfigured. Each list has a cap of 512 models.
 */
export const StewardConfig = obj({
	upstream: str({ max: 200 }),
	upstreamName: str({ max: MAX_MODEL_LABEL_LENGTH }),
	upstreamKind: str({ max: 200 }),
	providerType: str({ max: 100 }),
	whitelist: arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
	// Missing in legacy configs: Auto follows the direct whitelist until edited.
	routedModels: opt(arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS })),
	routerEnabled: bool(),
	order: arr(ModelId, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
	routerModel: str({ max: 256 }),
	fallbackModel: str({ max: 256 }),
	revision: int({ min: 0 }),
	updatedAt: EpochMs,
});
export type StewardConfig = Static<typeof StewardConfig>;

/** How a steward stands now, for its Settings status line. */
export const StewardStatus = obj({
	state: oneOf("unconfigured", "empty", "ready", "upstreamMissing", "unsupported"),
	exposed: int({ min: 0 }),
	masked: int({ min: 0 }),
	unavailable: int({ min: 0 }),
});
export type StewardStatus = Static<typeof StewardStatus>;

/** Last Auto routing decision, for Settings/agent status explainability. */
export const RouteDecision = obj({
	at: EpochMs,
	chosen: str({ max: 256 }),
	routerModel: str({ max: 256 }),
	tier: str({ max: 64 }),
	reason: str({ max: 512 }),
	fallback: bool(),
});
export type RouteDecision = Static<typeof RouteDecision>;

/**
 * A steward. Making one is a person's (Editor of the place); its maker is
 * Admin. Configure (Admin) chooses the upstream and edits the whitelist; the
 * interface's Read/Use/Manage ticks are the model provider interface's own.
 * Input may name the upstream and an initial whitelist; both can be changed
 * later in Settings. Empty whitelist exposes no direct models.
 */
export const StewardModels = stewardPlugin.thing("models", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { config: StewardConfig, status: StewardStatus, lastDecision: RouteDecision },
	methods: {
		/** Chooses (or clears, with an empty id) the upstream provider; answers the config as committed. */
		setUpstream: method(obj({ upstream: str({ max: 200 }), expectedRevision: opt(int({ min: 0 })) }), StewardConfig),
		/** Replaces the whitelist whole (the dual-list editor saves each transfer); answers the config. */
		setWhitelist: method(
			obj({
				whitelist: arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
				expectedRevision: opt(int({ min: 0 })),
			}),
			StewardConfig,
		),
		/** Replaces the Auto pool without changing the directly selectable models. */
		setRoutedModels: method(
			obj({
				routedModels: arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
				expectedRevision: int({ min: 0 }),
			}),
			StewardConfig,
		),
		setRouter: method(
			obj({
				routerEnabled: bool(),
				order: arr(ModelId, { max: MAX_MODEL_ALLOWLIST_ITEMS }),
				routerModel: str({ max: 256 }),
				fallbackModel: str({ max: 256 }),
				expectedRevision: opt(int({ min: 0 })),
			}),
			StewardConfig,
		),
		/** Upstream candidates this person may wrap, with their models, for Settings. */
		candidates: method(
			obj({}),
			obj({ rows: arr(ProviderRows), kinds: arr(obj({ provider: ProviderId, kind: str() })) }),
		),
	},
	ticks: {
		configure: {
			label: messages.message("tickConfigure"),
			for: "people",
			gives: [
				"config",
				"status",
				"lastDecision",
				"setUpstream",
				"setWhitelist",
				"setRoutedModels",
				"setRouter",
				"candidates",
			],
		},
	},
	input: obj({
		upstream: opt(str({ max: 200 })),
		whitelist: opt(arr(WhitelistItem, { max: MAX_MODEL_ALLOWLIST_ITEMS })),
	}),
});

/**
 * Worker-to-server request proxy: the worker facet sends one request (a
 * whitelisted model id or `auto`, the transcript context and stream options)
 * and polls for stream events. The server re-checks admission and the
 * selection policy, routes Auto (classifier included), fetches the upstream auth as
 * the server principal and performs the upstream call itself, so upstream
 * credentials never leave the server facet — no method here returns auth
 * material, upstream definitions or config. Auto replies report the selected backend.
 * Admission is an agent that may Use this steward; requests are bound to that agent's session.
 */
export const StewardProxy = stewardPlugin.remote("proxy", {
	version: 1,
	params: { meta: str({ max: 200 }) },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		/** Starts a proxied request; answers only its id. */
		start: method(
			obj({ model: ModelId, context: unknown(), options: opt(unknown()) }),
			obj({ requestId: str({ max: 64 }) }),
		),
		/** Long-polls stream events from `cursor` (snapshotted, secret-redacted). */
		events: method(
			obj({ requestId: str({ max: 64 }), cursor: int({ min: 0 }) }),
			obj({ events: arr(unknown()), nextCursor: int({ min: 0 }), done: bool() }),
		),
		/** Cancels a proxied request this session started. */
		cancel: method(obj({ requestId: str({ max: 64 }) }), obj({ cancelled: bool() })),
	},
});
