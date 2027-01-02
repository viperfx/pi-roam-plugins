// The meta-provider masking hook (`rcarmo.steward.masking`), shared so other
// plugins (Subscriptions, Usage, Telemetry) can learn what a steward masks
// without depending on the Steward plugin being enabled or importing its
// private modules. The Steward plugin serves it; consumers read `entries`
// live (it changes when a steward is configured, its upstream catalog
// refreshes, or one is made or removed) and resolve attribution to the original
// upstream provider and model ids.
import {
	arr,
	EpochMs,
	int,
	method,
	obj,
	oneOf,
	opt,
	plugin,
	Server,
	type Static,
	str,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";

const stewardPlugin = plugin("rcarmo.steward");

/**
 * One steward's masking, as the hook reports it: the steward thing
 * (`meta`) in its place (`workspace`), the upstream provider thing it wraps
 * (`upstream`, empty while unconfigured) with its name and pi-ai provider type,
 * the model ids it exposes (whitelisted and offered upstream now), masks
 * (offered upstream, not whitelisted) and keeps saved but unavailable
 * (whitelisted, not offered now), its config `revision`/`updatedAt`, and its
 * state. Model ids are always the original upstream ids.
 */
export const MaskingEntry = obj({
	meta: str(),
	workspace: WorkspaceId,
	upstream: str(),
	upstreamName: str(),
	providerType: str(),
	exposed: arr(str()),
	masked: arr(str()),
	unavailable: arr(str()),
	revision: int({ min: 0 }),
	updatedAt: EpochMs,
	state: oneOf("unconfigured", "empty", "ready", "upstreamMissing", "unsupported"),
});

/** One steward's masking (see `MaskingEntry`). */
export type MaskingEntry = Static<typeof MaskingEntry>;

/**
 * Every steward's masking on this Pi. Served by the Steward plugin on the
 * server. Admission: server-facet code of another plugin only — never
 * worker/session code, people or agents, since entries name masked models
 * in every place and subagents must not see outside-whitelist models.
 * Consumers must read this from their server facet. Principals carry no
 * plugin identity, so any plugin's server code can enumerate; that is the
 * platform trust boundary.
 * `list` answers the same entries as data, optionally only those whose
 * place is exactly `workspace`; `entries` state refreshes on a poll and is
 * the change-notification surface.
 */
export const StewardMasking = stewardPlugin.remote("masking", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { entries: arr(MaskingEntry) },
	methods: {
		list: method(obj({ workspace: opt(WorkspaceId) }), obj({ entries: arr(MaskingEntry) })),
	},
});

/** Server-only companion to the masking snapshot. A snapshot is not a grant.
 * Consumers check scope Use independently and must omit an unverified binding.
 * Keeping this separate lets existing masking consumers keep using version 1. */
export const StewardAccountAccess = stewardPlugin.remote("account-access", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		verify: method(
			obj({ meta: str(), workspace: WorkspaceId, upstream: str(), revision: int({ min: 0 }) }),
			obj({ upstreamHome: opt(WorkspaceId) }),
		),
	},
});
