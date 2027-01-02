// Server-facet-only planning for Steward-masked upstream accounts.
//
// The Steward masking hook (`rcarmo.steward.masking`, shared/steward-contract.ts)
// names exposed, masked and unavailable model ids for every steward on this
// Pi, and its admission is server-principal only for exactly that reason.
// This module is the reduction point: it consumes hook entries inside the
// Subscriptions server facet and emits account plans whose labels carry
// counts only. Model ids are read solely as lengths and never copied into a
// plan, a label or any other value that can reach the browser, a worker or an
// agent. Never import this module from the web or worker facets.

import type { KindName, WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import type { MaskingEntry } from "../../shared/steward-contract.ts";
import { MAX_STEWARD_MASKING_LABELS, type StewardMaskingLabel } from "./contract.ts";

/** The steward provider kind (`rcarmo.steward.models`). */
export const STEWARD_KIND = "rcarmo.steward.models" as KindName;

export type VerifiedMaskingEntry = MaskingEntry & {
	readonly upstreamHome: WorkspaceId;
	readonly recheck: () => Promise<boolean>;
};

/** One provider row the scope lists and may Use, in listed order. */
export interface ListedProvider {
	readonly provider: ProviderId;
	readonly name: string;
}

/**
 * One upstream account to resolve, grouped across every usable Steward that
 * masks it (and its direct row, when the upstream is also directly visible),
 * so its usage is fetched and shown exactly once.
 */
export interface StewardAccountPlan {
	/** The upstream provider thing whose credential and usage this account is. */
	readonly upstreamId: ProviderId;
	readonly upstreamHome: WorkspaceId;
	/** The row's `providerId`: a provider the scope can Use (direct upstream, else first Steward). */
	readonly representativeId: ProviderId;
	/** Whether the upstream is also directly visible and usable in this scope. */
	readonly direct: boolean;
	/** Upstream display name snapshot from the masking hook. */
	readonly upstreamName: string;
	/** Pi-ai provider type the hook reports for the upstream; cross-checked against its kind. */
	readonly providerType: string;
	/** Count-only masking labels, in listed order, capped at the wire limit. */
	readonly labels: readonly StewardMaskingLabel[];
	/** Steward ids that also select this account for a targeted read. Never sent on the wire. */
	readonly aliases: readonly ProviderId[];
	readonly additionalStewards: readonly Pick<StewardMaskingLabel, "stewardId" | "stewardName">[];
	/** Recheck every binding at the original revision and both original homes. */
	readonly verifyDelegation: () => Promise<boolean>;
	/** Listed index of the representative, for stable row order. */
	readonly order: number;
}

/**
 * Whether a masking entry may surface its upstream account at all. Only a
 * ready steward exposing at least one model does: an empty whitelist, an
 * unconfigured or unsupported steward, or a missing upstream means the
 * session can use nothing through it, so the upstream stays entirely outside
 * the whitelist and is not labelled, counted or resolved.
 */
export function maskingEntrySurfaces(entry: MaskingEntry): boolean {
	return entry.state === "ready" && entry.exposed.length > 0 && entry.upstream !== "" && entry.upstream !== entry.meta;
}

function labelOf(entry: MaskingEntry, stewardName: string): StewardMaskingLabel {
	return {
		stewardId: entry.meta as ProviderId,
		stewardName,
		exposedModels: entry.exposed.length,
		maskedModels: entry.masked.length,
		unavailableModels: entry.unavailable.length,
	};
}

/**
 * Group surfacing masking entries by upstream account.
 *
 * `usable` is the scope's listed providers it may Use, in listed order;
 * entries whose steward is not in it are discarded unread beyond the steward
 * id match, so stewards in other places never influence this scope. The
 * caller verifies each planned steward's kind is `STEWARD_KIND` before
 * resolving credentials. A plan is `direct` when its upstream is itself in
 * `usable`; its representative is then the upstream, otherwise the first
 * steward in listed order.
 */
export function planStewardAccounts(
	usable: readonly ListedProvider[],
	entries: readonly VerifiedMaskingEntry[],
): StewardAccountPlan[] {
	const usableById = new Map(usable.map((row, index) => [row.provider, { row, index }]));
	const byUpstream = new Map<
		string,
		{ entry: VerifiedMaskingEntry; label: StewardMaskingLabel; firstOrder: number }[]
	>();
	for (const entry of entries) {
		if (!maskingEntrySurfaces(entry)) continue;
		const steward = usableById.get(entry.meta as ProviderId);
		if (!steward) continue;
		const group = byUpstream.get(entry.upstream) ?? [];
		// One label per steward, even if the hook repeats an entry.
		if (!group.some((item) => item.entry.meta === entry.meta)) {
			group.push({ entry, label: labelOf(entry, steward.row.name.trim()), firstOrder: steward.index });
		}
		byUpstream.set(entry.upstream, group);
	}

	const plans: StewardAccountPlan[] = [];
	for (const [upstream, group] of byUpstream) {
		group.sort((a, b) => a.firstOrder - b.firstOrder);
		const labels = group.map((item) => item.label);
		const checks = group.map(({ entry }) => entry.recheck);
		const direct = usableById.get(upstream as ProviderId);
		const representativeId = direct ? (upstream as ProviderId) : labels[0]!.stewardId;
		plans.push({
			upstreamId: upstream as ProviderId,
			upstreamHome: group[0]!.entry.upstreamHome,
			representativeId,
			direct: direct !== undefined,
			upstreamName: group[0]!.entry.upstreamName,
			providerType: group[0]!.entry.providerType,
			labels: labels.slice(0, MAX_STEWARD_MASKING_LABELS),
			additionalStewards: labels
				.slice(MAX_STEWARD_MASKING_LABELS)
				.map(({ stewardId, stewardName }) => ({ stewardId, stewardName })),
			verifyDelegation: async () => (await Promise.all(checks.map((check) => check()))).every(Boolean),
			aliases: labels.map((label) => label.stewardId).filter((id) => id !== representativeId),
			order: direct ? direct.index : group[0]!.firstOrder,
		});
	}
	return plans.sort((a, b) => a.order - b.order);
}

/**
 * Whether a targeted read selects a plan: by its representative or by any
 * steward masking it. A hidden upstream id alone never selects its plan, so
 * guessing it confirms nothing.
 */
export function planMatchesFilter(plan: StewardAccountPlan, filter: ProviderId | undefined): boolean {
	return filter === undefined || plan.representativeId === filter || plan.aliases.includes(filter);
}
