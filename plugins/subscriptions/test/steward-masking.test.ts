import assert from "node:assert/strict";
import { it } from "node:test";
import type { ProviderId } from "@earendil-works/pi-roam/v1/providers";
import type { MaskingEntry } from "../../../shared/steward-contract.ts";
import { accountServesProvider, type SubscriptionAccount } from "../contract.ts";
import { createSubscriptionService, type ResolvedSubscriptionAccount } from "../service.ts";
import {
	maskingEntrySurfaces,
	planMatchesFilter,
	planStewardAccounts,
	type VerifiedMaskingEntry,
} from "../steward-masking.ts";

const steward = "steward-1" as ProviderId;
const steward2 = "steward-2" as ProviderId;
const upstream = "upstream-1" as ProviderId;
const other = "other-1" as ProviderId;

// Model ids a subagent must never learn: masked, exposed and unavailable alike
// stay inside the server facet; only their counts may leave it.
const MASKED_ID = "secret-masked-model";
const EXPOSED_ID = "exposed-model";
const UNAVAILABLE_ID = "gone-model";

function entry(overrides: Partial<MaskingEntry> = {}): VerifiedMaskingEntry {
	return {
		meta: steward,
		upstreamHome: "provider-home" as MaskingEntry["workspace"],
		recheck: async () => true,
		workspace: "place" as MaskingEntry["workspace"],
		upstream,
		upstreamName: "Upstream Account",
		providerType: "openrouter",
		exposed: [EXPOSED_ID],
		masked: [MASKED_ID, "another-masked-model"],
		unavailable: [UNAVAILABLE_ID],
		revision: 3,
		updatedAt: 1_700_000_000_000 as MaskingEntry["updatedAt"],
		state: "ready",
		...overrides,
	};
}

const usableViaOnly = [
	{ provider: steward, name: "Careful Steward" },
	{ provider: other, name: "Other" },
];

it("labels a hidden upstream by counts only, keyed by the usable steward", () => {
	const plans = planStewardAccounts(usableViaOnly, [entry()]);
	assert.equal(plans.length, 1);
	const plan = plans[0]!;
	assert.equal(plan.upstreamId, upstream);
	assert.equal(plan.representativeId, steward);
	assert.equal(plan.direct, false);
	assert.deepEqual(plan.labels, [
		{ stewardId: steward, stewardName: "Careful Steward", exposedModels: 1, maskedModels: 2, unavailableModels: 1 },
	]);
	assert.deepEqual(plan.aliases, []);
	const serialised = JSON.stringify(plans);
	for (const id of [MASKED_ID, EXPOSED_ID, UNAVAILABLE_ID, "another-masked-model"]) {
		assert.ok(!serialised.includes(id), `plan must not carry model id ${id}`);
	}
});

it("does not surface empty, unconfigured, unsupported or missing-upstream stewards", () => {
	for (const overrides of [
		{ state: "empty" as const, exposed: [], unavailable: [] },
		{ state: "unconfigured" as const, upstream: "", exposed: [], masked: [], unavailable: [] },
		{ state: "unsupported" as const },
		{ state: "upstreamMissing" as const, exposed: [], masked: [], unavailable: [EXPOSED_ID] },
		// Ready on paper but every whitelisted model is unavailable: nothing is
		// usable through the steward, so the upstream stays unlabelled.
		{ exposed: [], unavailable: [EXPOSED_ID, UNAVAILABLE_ID] },
		{ upstream: steward },
	]) {
		assert.equal(maskingEntrySurfaces(entry(overrides)), false, JSON.stringify(overrides));
		assert.deepEqual(planStewardAccounts(usableViaOnly, [entry(overrides)]), []);
	}
});

it("discards stewards the scope cannot use and repeated entries", () => {
	assert.deepEqual(planStewardAccounts([{ provider: other, name: "Other" }], [entry()]), []);
	const plans = planStewardAccounts(usableViaOnly, [entry(), entry()]);
	assert.equal(plans.length, 1);
	assert.equal(plans[0]!.labels.length, 1);
});

it("merges a directly visible upstream into one plan keyed by the upstream", () => {
	const usable = [
		{ provider: steward, name: "Careful Steward" },
		{ provider: upstream, name: "Upstream Account" },
	];
	const [plan] = planStewardAccounts(usable, [entry()]);
	assert.equal(plan!.direct, true);
	assert.equal(plan!.representativeId, upstream);
	assert.deepEqual(plan!.aliases, [steward]);
	assert.ok(planMatchesFilter(plan!, undefined));
	assert.ok(planMatchesFilter(plan!, upstream));
	assert.ok(planMatchesFilter(plan!, steward));
	assert.ok(!planMatchesFilter(plan!, other));
});

it("groups several stewards masking one upstream and never selects by hidden upstream id", () => {
	const usable = [
		{ provider: steward, name: "First" },
		{ provider: steward2, name: "Second" },
	];
	const [plan] = planStewardAccounts(usable, [entry(), entry({ meta: steward2, masked: [] })]);
	assert.equal(plan!.representativeId, steward);
	assert.deepEqual(plan!.aliases, [steward2]);
	assert.deepEqual(
		plan!.labels.map((label) => [label.stewardName, label.maskedModels]),
		[
			["First", 2],
			["Second", 0],
		],
	);
	assert.ok(planMatchesFilter(plan!, steward2));
	assert.ok(!planMatchesFilter(plan!, upstream), "guessing the hidden upstream id confirms nothing");
});

it("accountServesProvider matches the row and its stewards", () => {
	const account = {
		providerId: upstream,
		viaSteward: [{ stewardId: steward, stewardName: "S", exposedModels: 1, maskedModels: 0, unavailableModels: 0 }],
	} as SubscriptionAccount;
	assert.ok(accountServesProvider(account, upstream));
	assert.ok(accountServesProvider(account, steward));
	assert.ok(!accountServesProvider(account, other));
});

function groupedCredential(labels: ResolvedSubscriptionAccount["viaSteward"]): ResolvedSubscriptionAccount {
	return {
		providerId: steward,
		thingKind: "pi.providers.openrouter" as ResolvedSubscriptionAccount["thingKind"],
		accountName: "Upstream Account",
		provider: "openrouter",
		token: "fake-token",
		viaSteward: labels,
		aliases: [steward2],
	};
}

const label = {
	stewardId: steward,
	stewardName: "Careful Steward",
	exposedModels: 1,
	maskedModels: 2,
	unavailableModels: 1,
};

it("fetches a grouped account once, selects it by alias and leaks no ids or aliases", async () => {
	let fetches = 0;
	const service = createSubscriptionService({
		fetcher: async () => {
			fetches++;
			return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
		},
	});
	const list = async () => [groupedCredential([label])];
	const accounts = await service(undefined, false, list);
	assert.equal(accounts.length, 1);
	assert.equal(fetches, 1);
	assert.deepEqual(accounts[0]!.viaSteward, [label]);
	const serialised = JSON.stringify(accounts);
	for (const secret of [MASKED_ID, EXPOSED_ID, UNAVAILABLE_ID, "fake-token", steward2]) {
		assert.ok(!serialised.includes(secret), `worker/agent payload must not carry ${secret}`);
	}
	// Targeted by the other steward's id: same cached row, no second fetch.
	const targeted = await service(steward2, false, list);
	assert.deepEqual(
		targeted.map((account) => account.providerId),
		[steward],
	);
	assert.equal(fetches, 1);
	// Targeted by an unrelated id: nothing.
	assert.deepEqual(await service(other, false, list), []);
});

it("refreshes masking labels on a cached reading and drops them with the steward", async () => {
	let fetches = 0;
	const service = createSubscriptionService({
		fetcher: async () => {
			fetches++;
			return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
		},
	});
	const first = await service(undefined, false, async () => [groupedCredential([label])]);
	assert.deepEqual(first[0]!.viaSteward, [label]);
	const recounted = { ...label, exposedModels: 2, maskedModels: 1, unavailableModels: 0 };
	const second = await service(undefined, false, async () => [groupedCredential([recounted])]);
	assert.deepEqual(second[0]!.viaSteward, [recounted]);
	assert.equal(fetches, 1, "label changes do not refetch usage");
	const third = await service(undefined, false, async () => [groupedCredential(undefined)]);
	assert.equal(third[0]!.viaSteward, undefined);
	assert.ok(!("viaSteward" in third[0]!));
	assert.equal(fetches, 1);
});

it("selects a Steward beyond the display limit without publishing extra labels", async () => {
	const rows = Array.from({ length: 34 }, (_, n) => ({
		provider: `steward-${n}` as ProviderId,
		name: `Steward ${n}`,
	}));
	const [plan] = planStewardAccounts(
		rows,
		rows.map(({ provider }) => entry({ meta: provider })),
	);
	assert.equal(plan!.labels.length, 32);
	const last = rows.at(-1)!.provider;
	assert.ok(planMatchesFilter(plan!, last));
	const service = createSubscriptionService({
		fetcher: async () => Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } }),
	});
	const list = async () => [
		{
			...groupedCredential(plan!.labels),
			providerId: plan!.representativeId,
			aliases: plan!.aliases,
			additionalStewards: plan!.additionalStewards,
		},
	];
	const result = await service(last, false, list);
	assert.equal(result.length, 1);
	assert.ok(!JSON.stringify(result).includes(last));
	const owner = createSubscriptionService({
		includeStewardSelectors: true,
		fetcher: async () => Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } }),
	});
	const [row] = await owner(undefined, false, list);
	assert.ok(accountServesProvider(row!, last));
	assert.equal(row!.viaSteward?.length, 32);
	assert.deepEqual(
		row!.additionalStewards,
		rows.slice(32).map((item) => ({ stewardId: item.provider, stewardName: item.name })),
	);
	assert.ok(!JSON.stringify(row).includes(upstream));
});

it("shares a pending reading but publishes only each caller's latest allowed labels", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let fetches = 0;
	const service = createSubscriptionService({
		fetcher: async () => {
			fetches++;
			started.resolve();
			await release.promise;
			return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
		},
	});
	const secondary = { ...label, stewardId: steward2, stewardName: "Second" };
	let listed = [label, secondary];
	const list = async () => [{ ...groupedCredential(listed), aliases: listed.slice(1).map((item) => item.stewardId) }];
	const first = service(undefined, false, list);
	await started.promise;
	const targeted = service(steward2, false, list);
	const updated = { ...label, maskedModels: 7 };
	const second = service(undefined, false, async () => [groupedCredential([updated])]);
	listed = [label];
	release.resolve();
	assert.deepEqual((await first)[0]?.viaSteward, [label]);
	assert.deepEqual((await second)[0]?.viaSteward, [updated]);
	assert.deepEqual(await targeted, []);
	assert.equal(fetches, 1);
});

it("rechecks hidden readings and status after the last account resolves, keeping direct Use", async () => {
	const later = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let discoveries = 0;
	let granted = true;
	const service = createSubscriptionService({
		fetcher: async () => Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } }),
		listAccounts: async () => {
			const final = ++discoveries === 2;
			const hidden = { ...groupedCredential([label]), aliases: [], verifyDelegation: async () => !final || granted };
			const status = {
				providerId: steward2,
				provider: "openai" as const,
				accountName: "Status",
				status: "signedIn" as const,
				verifyDelegation: async () => {
					throw new Error("Unavailable verifier");
				},
			};
			if (final) {
				later.resolve();
				await release.promise;
			}
			return [
				hidden,
				status,
				{ providerId: other, provider: "openrouter", accountName: "Direct", token: "fixture" },
			];
		},
	});
	const read = service();
	await later.promise;
	granted = false;
	release.resolve();
	const result = await read;
	assert.deepEqual(
		result.map((row) => row.providerId),
		[other],
	);
	assert.equal(result[0]?.usage?.balance?.available, 35);
});

it("does not publish a cached reading after a secondary Steward loses Use during the final checks", async () => {
	let fetches = 0;
	const service = createSubscriptionService({
		fetcher: async () => {
			fetches++;
			return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
		},
	});
	const hidden = { ...groupedCredential([label]), verifyDelegation: async () => true };
	const list = async () => [hidden];
	assert.equal((await service(undefined, false, list)).length, 1);
	let allowed = true;
	const status: ResolvedSubscriptionAccount = {
		providerId: other,
		provider: "openai",
		status: "signedIn",
		accountName: "Status",
		verifyDelegation: async () => {
			await Promise.resolve();
			allowed = false;
			return true;
		},
	};
	const result = await service(undefined, false, async () => [hidden, status], {
		allows: (id) => id !== steward2 || allowed,
	});
	assert.deepEqual(
		result.map((row) => row.providerId),
		[other],
	);
	assert.equal(fetches, 1);
});

it("keeps direct usage and publishes only Steward metadata allowed at the end of the batch", async () => {
	const revokedLabel = { ...label, stewardId: steward2, stewardName: "Second" };
	const keptSelector = { stewardId: "steward-33" as ProviderId, stewardName: "Steward 33" };
	const revokedSelector = { stewardId: "steward-34" as ProviderId, stewardName: "Steward 34" };
	const direct = {
		...groupedCredential([label, revokedLabel]),
		providerId: upstream,
		aliases: [steward, steward2, keptSelector.stewardId, revokedSelector.stewardId],
		additionalStewards: [keptSelector, revokedSelector],
	};
	const denied = new Set<ProviderId>();
	let discoveries = 0;
	const service = createSubscriptionService({
		includeStewardSelectors: true,
		fetcher: async () => Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } }),
		listAccounts: async () => {
			const final = ++discoveries === 2;
			return [
				direct,
				{
					providerId: other,
					provider: "openai",
					status: "signedIn",
					accountName: "Status",
					verifyDelegation: async () => {
						if (final) {
							denied.add(steward2);
							denied.add(revokedSelector.stewardId);
						}
						return true;
					},
				},
			];
		},
	});
	const result = await service(undefined, false, undefined, { allows: (id) => !denied.has(id) });
	const account = result.find((row) => row.providerId === upstream);
	assert.equal(account?.usage?.balance?.available, 35);
	assert.deepEqual(account?.viaSteward, [label]);
	assert.deepEqual(account?.additionalStewards, [keptSelector]);
});

it("does not return a directly usable account through a Steward that lost Use during refresh", async () => {
	let discoveries = 0;
	let stewardAllowed = true;
	const direct = { ...groupedCredential([label]), providerId: upstream, aliases: [steward] };
	const service = createSubscriptionService({
		fetcher: async () => Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } }),
		listAccounts: async () => {
			if (++discoveries === 2) stewardAllowed = false;
			return [direct];
		},
	});
	const access = { allows: (id: ProviderId) => id !== steward || stewardAllowed };
	assert.deepEqual(await service(steward, false, undefined, access), []);
	const [account] = await service(upstream, false, undefined, access);
	assert.equal(account?.usage?.balance?.available, 35);
	assert.equal(account?.viaSteward, undefined);
});

it("keeps a completed request joinable while its discovery is rechecked", async () => {
	const rechecking = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let fetches = 0;
	let lists = 0;
	const service = createSubscriptionService({
		fetcher: async () => {
			fetches++;
			return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
		},
	});
	const first = service(undefined, false, async () => {
		if (++lists === 2) {
			rechecking.resolve();
			await release.promise;
		}
		return [groupedCredential([label])];
	});
	await rechecking.promise;
	try {
		const second = await service(undefined, false, async () => [groupedCredential([label])]);
		assert.equal(second[0]?.usage?.balance?.available, 35);
		assert.equal(fetches, 1);
	} finally {
		release.resolve();
		await first;
	}
});
