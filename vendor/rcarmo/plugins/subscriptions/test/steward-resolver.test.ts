import assert from "node:assert/strict";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	constant,
	type PiRoamPrincipal,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { builtInKindOf, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { OneThing, ThingRecords, Things } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { type MaskingEntry, StewardAccountAccess, StewardMasking } from "../../../shared/steward-contract.ts";
import type { SubscriptionAccount } from "../contract.ts";
import { SubscriptionsWorkerReader } from "../contract.ts";
import facet, { resolveScopedAccounts } from "../server.ts";

const steward = "steward-1" as ProviderId;
const upstream = "upstream-1" as ProviderId;
const work = "work" as SessionId;

const MASKED_ID = "secret-masked-model";
const EXPOSED_ID = "exposed-model";
const UNAVAILABLE_ID = "gone-model";

function maskingEntry(overrides: Partial<MaskingEntry> = {}): MaskingEntry {
	return {
		meta: steward,
		workspace: "place" as MaskingEntry["workspace"],
		upstream,
		upstreamName: "Upstream Account",
		providerType: "openrouter",
		exposed: [EXPOSED_ID],
		masked: [MASKED_ID],
		unavailable: [UNAVAILABLE_ID],
		revision: 1,
		updatedAt: 1_700_000_000_000 as MaskingEntry["updatedAt"],
		state: "ready",
		...overrides,
	};
}

/**
 * Fake server: a steward and its openrouter upstream are listed; `grants`
 * decides which of them the session may Use. The upstream is listed wider
 * than the grants, as SessionModels does. Calls record metadata, vault and
 * masking reads so tests can prove a hidden upstream is never resolved when
 * it must not surface.
 */
function fakeServer(options: {
	grants: ProviderId[];
	entries?: MaskingEntry[];
	maskingFails?: boolean;
	delegated?: () => boolean;
	upstreamHome?: () => string;
	missingVerifier?: boolean;
}) {
	const calls: string[] = [];
	const kinds = new Map<string, string>([
		[steward, "rcarmo.steward.models"],
		[upstream, "pi.providers.openrouter"],
	]);
	const rows = [
		{ provider: steward, name: "Careful Steward" },
		{ provider: upstream, name: "Upstream Account" },
	];
	const server = {
		...BACKGROUND_CONTEXT,
		get: async (contract: unknown, params: { thing?: string; workspace?: string }) => {
			if (contract === SessionModels) {
				return {
					complete: constant(true),
					providers: constant(options.grants),
					listed: constant({ rows }),
				};
			}
			if (contract === StewardMasking) {
				calls.push("masking");
				if (options.maskingFails) throw new Error("steward plugin off");
				return { list: async () => ({ entries: options.entries ?? [maskingEntry()] }) };
			}
			if (contract === StewardAccountAccess) {
				if (options.missingVerifier) throw new Error("No live verifier");
				return {
					verify: async (request: unknown) => {
						calls.push("verify");
						assert.deepEqual(request, { meta: steward, workspace: "place", upstream, revision: 1 });
						return options.delegated?.() === false
							? {}
							: { upstreamHome: options.upstreamHome?.() ?? "provider-home" };
					},
				};
			}
			if (contract === Things) {
				return {
					kindOf: async ({ thing }: { thing: string }) => {
						calls.push(`kind:${thing}`);
						return kinds.get(thing);
					},
				};
			}
			if (contract === OneThing) return { thing: constant("radius-account") };
			if (contract === ThingRecords) {
				return {
					records: {
						ofThing: {
							page: async ({ thing }: { thing: string }) => {
								calls.push(`records:${thing}`);
								return { items: [{ token: "a" }] };
							},
						},
					},
				};
			}
			if (contract === Secrets) {
				return {
					get: async ({ thing }: { thing: string }) => {
						calls.push(`vault:${thing}`);
						return new TextEncoder().encode(
							JSON.stringify({ type: "oauth", access: "fake-access", expires: Date.now() + 120_000 }),
						);
					},
				};
			}
			if (contract === builtInKindOf("openrouter")?.contract) {
				calls.push(`metadata:${params.thing}`, `workspace:${params.workspace}`);
				return {
					info: constant({ providerType: "openrouter", method: "oauth", status: "signedIn" }),
					source: constant({ kind: "stored" }),
					authorize: async () => ({ auth: { apiKey: "configured-key" } }),
				};
			}
			throw new Error("Unexpected server contract");
		},
	} as unknown as Ctx<PiRoamPrincipal>;
	return { calls, server };
}

async function resolve(server: Ctx<PiRoamPrincipal>, filter?: ProviderId) {
	const scope = { workspace: work, agents: "own" } as const;
	const models = await server.get(SessionModels, scope);
	return resolveScopedAccounts(server, scope, models, (id) => models.providers.value.includes(id), filter);
}

it("resolves a hidden upstream through its steward, labelled by counts only", async () => {
	const { calls, server } = fakeServer({ grants: [steward] });
	const accounts = await resolve(server);
	assert.equal(accounts.length, 1);
	const account = accounts[0]!;
	assert.equal(account.providerId, steward, "row is keyed by the usable steward");
	assert.equal(account.provider, "openrouter");
	assert.equal(account.accountName, "Upstream Account");
	assert.equal(account.thingKind, "pi.providers.openrouter");
	assert.deepEqual(account.viaSteward, [
		{ stewardId: steward, stewardName: "Careful Steward", exposedModels: 1, maskedModels: 1, unavailableModels: 1 },
	]);
	assert.ok(account.provider === "openrouter" && account.token === "fake-access");
	const { token: _token, ...publicFields } = account as { token?: string };
	const serialised = JSON.stringify(publicFields);
	for (const id of [MASKED_ID, EXPOSED_ID, UNAVAILABLE_ID]) {
		assert.ok(!serialised.includes(id), `resolved account must not carry model id ${id}`);
	}
	assert.ok(calls.includes(`vault:${upstream}`), "upstream credential resolves server-side");
	assert.ok(calls.includes("workspace:provider-home"));
});

it("ignores a ready snapshot without current delegation and keeps independent direct Use", async () => {
	for (const missingVerifier of [false, true]) {
		const denied = fakeServer({ grants: [steward], delegated: () => false, missingVerifier });
		assert.equal((await resolve(denied.server)).length, 0);
		assert.ok(!denied.calls.some((c) => /^(metadata|records|vault):/.test(c)));
		const direct = fakeServer({ grants: [upstream, steward], delegated: () => false, missingVerifier });
		const accounts = await resolve(direct.server);
		assert.equal(accounts[0]?.providerId, upstream);
		assert.equal(accounts[0]?.viaSteward, undefined);
		assert.ok(direct.calls.includes("workspace:work"));
	}
});

it("shows a directly visible upstream once, annotated, selectable by steward or upstream", async () => {
	const { server } = fakeServer({ grants: [steward, upstream] });
	for (const filter of [undefined, upstream, steward] as const) {
		const accounts = await resolve(server, filter);
		assert.equal(accounts.length, 1, `filter ${filter}`);
		assert.equal(accounts[0]!.providerId, upstream);
		assert.deepEqual(accounts[0]!.aliases, [steward]);
		assert.equal(accounts[0]!.viaSteward?.[0]?.maskedModels, 1);
	}
});

it("never resolves the upstream for an empty whitelist or a missing upstream", async () => {
	for (const entries of [
		[maskingEntry({ state: "empty", exposed: [], unavailable: [] })],
		[maskingEntry({ state: "upstreamMissing", exposed: [], masked: [], unavailable: [EXPOSED_ID] })],
		[maskingEntry({ exposed: [], unavailable: [EXPOSED_ID, UNAVAILABLE_ID] })],
	]) {
		const { calls, server } = fakeServer({ grants: [steward], entries });
		assert.deepEqual(await resolve(server), []);
		assert.ok(!calls.some((call) => call.includes(upstream)), `upstream untouched: ${calls}`);
	}
});

it("confirms nothing when targeted by the hidden upstream id or without steward Use", async () => {
	const targeted = fakeServer({ grants: [steward] });
	assert.deepEqual(await resolve(targeted.server, upstream), []);
	assert.ok(!targeted.calls.some((call) => call.startsWith("vault:") || call.startsWith("metadata:")));

	const ungranted = fakeServer({ grants: [] });
	assert.deepEqual(await resolve(ungranted.server), []);
	assert.ok(!ungranted.calls.some((call) => call.includes(upstream) && !call.startsWith("kind:")));
	assert.ok(!ungranted.calls.some((call) => call.startsWith("vault:")));
});

it("falls back to the plain direct row when the masking entry does not verify", async () => {
	// Provider type in the hook disagrees with the upstream kind.
	const viaOnly = fakeServer({ grants: [steward], entries: [maskingEntry({ providerType: "anthropic" })] });
	assert.deepEqual(await resolve(viaOnly.server), []);
	assert.ok(!viaOnly.calls.some((call) => call.startsWith("vault:")));

	const direct = fakeServer({
		grants: [steward, upstream],
		entries: [maskingEntry({ providerType: "anthropic" })],
	});
	const accounts = await resolve(direct.server);
	assert.equal(accounts.length, 1);
	assert.equal(accounts[0]!.providerId, upstream);
	assert.equal(accounts[0]!.viaSteward, undefined);
});

it("resolves direct accounts unchanged when the Steward plugin is off", async () => {
	const { server } = fakeServer({ grants: [steward, upstream], maskingFails: true });
	const accounts = await resolve(server);
	assert.deepEqual(
		accounts.map((account) => account.providerId),
		[upstream],
	);
	assert.equal(accounts[0]!.viaSteward, undefined);
});

function workerReader(server: Ctx<PiRoamPrincipal>) {
	type Reader = {
		list: (args: object, ctx: unknown) => Promise<{ accounts: SubscriptionAccount[] }>;
	};
	let factory!: (params: object, principal: object, admitted: object, self: object) => Reader;
	const host = {
		serve(contract: unknown, make: typeof factory) {
			if (contract === SubscriptionsWorkerReader) factory = make;
		},
	};
	facet.setup(
		host as unknown as Parameters<typeof facet.setup>[0],
		{ contribute: () => {} } as unknown as Parameters<typeof facet.setup>[1],
	);
	const runtime = { host: { root: async (fn: (ctx: unknown) => Promise<unknown>) => fn(server) } };
	const reader = factory(
		{},
		{ kind: "worker", session: work },
		{ session: work },
		{ registry: () => ({ value: runtime }) },
	);
	return () => reader.list({ refresh: true }, BACKGROUND_CONTEXT);
}

it("requires fresh discovery when the provider home changes before a vault read", async () => {
	const { server, calls } = fakeServer({
		grants: [steward],
		upstreamHome: () => (calls.includes(`records:${upstream}`) ? "new-home" : "provider-home"),
	});
	assert.deepEqual(await resolve(server), []);
	assert.ok(!calls.includes(`vault:${upstream}`));
	assert.equal((await resolve(server))[0]?.providerId, steward);
	assert.ok(calls.includes("workspace:new-home"));
	assert.ok(calls.includes(`vault:${upstream}`));
});

it("checks the exact binding at each masked credential and quota boundary", async (t) => {
	const { server, calls } = fakeServer({ grants: [steward] });
	t.mock.method(globalThis, "fetch", async () => {
		calls.push("usage");
		return Response.json({ data: { usage: 1, limit: 4, limit_remaining: 3 } });
	});
	assert.equal((await workerReader(server)()).accounts.length, 1);
	for (const [index, call] of calls.entries()) {
		if (call.startsWith("vault:") || call === "usage") assert.equal(calls[index - 1], "verify", call);
	}
	assert.ok(calls.includes("usage"));
});

it("rechecks live delegation after a usage read despite an unchanged ready snapshot", async (t) => {
	let delegated = true;
	const { server, calls } = fakeServer({ grants: [steward], delegated: () => delegated });
	t.mock.method(globalThis, "fetch", async () => {
		delegated = false;
		return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
	});
	const { accounts } = await workerReader(server)();
	assert.equal(accounts.length, 0);
	assert.equal(calls.filter((item) => item.startsWith("vault:")).length, 1);
});

it("worker reader payload carries counts, never masked model ids or the token", async (t) => {
	const { server } = fakeServer({ grants: [steward] });
	let fetches = 0;
	t.mock.method(globalThis, "fetch", async () => {
		fetches++;
		return Response.json({ data: { usage: 15, limit: 50, limit_remaining: 35 } });
	});
	const { accounts } = await workerReader(server)();
	assert.equal(fetches, 1, "grouped account fetched exactly once");
	assert.equal(accounts.length, 1);
	assert.equal(accounts[0]!.providerId, steward);
	assert.deepEqual(accounts[0]!.viaSteward, [
		{ stewardId: steward, stewardName: "Careful Steward", exposedModels: 1, maskedModels: 1, unavailableModels: 1 },
	]);
	assert.equal(accounts[0]!.usage?.balance?.available, 35);
	const serialised = JSON.stringify(accounts);
	for (const secret of [MASKED_ID, EXPOSED_ID, UNAVAILABLE_ID, "fake-access", upstream]) {
		assert.ok(!serialised.includes(secret), `worker payload must not carry ${secret}`);
	}
});
