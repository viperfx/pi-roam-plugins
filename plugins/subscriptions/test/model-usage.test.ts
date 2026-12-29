import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, sessionOf, until } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { AssistantEntry, type Conversation, type Cursor, type EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import {
	MODEL_USAGE_BARS,
	MODEL_USAGE_WINDOW_MS,
	SubscriptionsModelUsage,
	SubscriptionsModelUsageWorker,
} from "../model-usage.ts";
import { collectModelStretch } from "../model-usage.worker.ts";

const SYNTHETIC_NOW = 10_000_000;
const main = conversationId(ROOT_CONVERSATION);
const other = conversationId(ids.conversation("2"));
const current = { provider: "example/provider", model: "fast" };
const second = { provider: "another/provider", model: "fast" };
const entry = (
	timestamp: number,
	tokens: number,
	selection = current,
	conversationId = main,
	options?: { kind?: string; cacheRead?: number; stopReason?: string; durationMs?: number },
) =>
	({
		kind: options?.kind ?? AssistantEntry.kind,
		conversationId,
		model: [
			{
				role: "assistant",
				timestamp,
				durationMs: options?.durationMs ?? 2,
				stopReason: options?.stopReason ?? "stop",
				...selection,
				usage: { totalTokens: tokens, cacheRead: options?.cacheRead ?? 0 },
			},
		],
	}) as unknown as EntryRecord;

const bins = (counts: readonly number[]) => counts.map((total) => ({ total, cacheRead: 0 }));

function history(items: EntryRecord[]) {
	let calls = 0;
	const source: Pick<Conversation, "entries" | "id"> = {
		id: main,
		entries: async (query, limit, cursor) => {
			assert.equal(query.order, "descending");
			calls++;
			const offset = cursor === undefined ? 0 : Number(cursor.offset);
			const next = offset + limit;
			return {
				items: items.slice(offset, next),
				...(next < items.length ? { next: { offset: next } satisfies Cursor } : {}),
			};
		},
	};
	return { source, calls: () => calls };
}

it("bins the latest exact model run at real times and leaves gaps between completed replies", async () => {
	const fixture = history([entry(5100, 20), entry(1100, 10), entry(710, 300, second), entry(100, 800)]);
	assert.deepEqual((await collectModelStretch(fixture.source, current, ctx, SYNTHETIC_NOW)).histogram, {
		start: 1100,
		end: 5102,
		bars: bins([10, 0, 0, 0, 20]),
		total: 30,
	});
	assert.deepEqual(await collectModelStretch(fixture.source, second, ctx, SYNTHETIC_NOW), {
		histogram: null,
		partial: false,
		refreshAfterMs: null,
	});
	assert.deepEqual(
		await collectModelStretch(
			history([entry(100, 0), entry(10, 99, current, other)]).source,
			current,
			ctx,
			SYNTHETIC_NOW,
		),
		{ histogram: null, partial: false, refreshAfterMs: null },
	);
});

it("combines simultaneous replies in one bin and keeps its non-cumulative count", async () => {
	const { source } = history([entry(100, 10), entry(100, 30)]);
	assert.deepEqual((await collectModelStretch(source, current, ctx, SYNTHETIC_NOW)).histogram, {
		start: 100,
		end: 102,
		bars: bins([40]),
		total: 40,
	});
});

it("excludes copied context and aborted replies and stops at another model on the same account", async () => {
	const sameAccountOtherModel = { ...current, model: "other" };
	const { source } = history([
		entry(7000, 45, current, main, { cacheRead: 30 }),
		entry(6500, 512, current, main, { kind: "pi.system" }),
		entry(6000, 233, current, main, { stopReason: "aborted" }),
		entry(5000, 133, sameAccountOtherModel, main, { stopReason: "error" }),
		entry(4000, 20, current, main, { cacheRead: 6 }),
		entry(3000, 500, sameAccountOtherModel),
		entry(2000, 1000, current),
	]);
	const result = await collectModelStretch(source, current, ctx, SYNTHETIC_NOW);
	assert.deepEqual(result.histogram, {
		start: 4000,
		end: 7002,
		bars: [{ total: 20, cacheRead: 6 }, ...bins([0, 0]), { total: 45, cacheRead: 30 }],
		total: 65,
	});
	assert.deepEqual(await collectModelStretch(source, sameAccountOtherModel, ctx, SYNTHETIC_NOW), {
		histogram: null,
		partial: false,
		refreshAfterMs: null,
	});
});

it("caps history pages and time bins without losing tokens from the sampled stretch", async () => {
	const fixture = history(Array.from({ length: 330 }, (_, i) => entry(1_000_000 - i * 1000, 5)));
	const result = await collectModelStretch(fixture.source, current, ctx, SYNTHETIC_NOW);
	assert.equal(fixture.calls(), 4);
	assert.equal(result.partial, true);
	assert.equal(result.histogram?.bars.length, MODEL_USAGE_BARS);
	assert.equal(result.histogram?.start, 745000);
	assert.equal(result.histogram?.end, 1000002);
	assert.equal(result.histogram?.total, 1280);
	assert.equal(
		result.histogram?.bars.reduce((sum, n) => sum + n.total, 0),
		1280,
	);
});

it("clips the first request to the rolling window and counts by completion before forming the bins", async () => {
	const now = 3 * MODEL_USAGE_WINDOW_MS;
	const cutoff = now - MODEL_USAGE_WINDOW_MS;
	const fixture = history([
		entry(now + 3_000, 900), // A future timestamp does not enlarge the plot or count yet.
		entry(now - 2, 20, current, main, { cacheRead: 7 }),
		entry(cutoff - 3_000, 40, current, main, { durationMs: 3_000, cacheRead: 21 }),
		entry(cutoff - 5_000, 1_000),
	]);
	const result = await collectModelStretch(fixture.source, current, ctx, now);
	const chart = result.histogram;
	assert.ok(chart);
	assert.equal(chart.start, cutoff);
	assert.equal(chart.end, now);
	assert.equal(chart.end - chart.start, MODEL_USAGE_WINDOW_MS);
	assert.equal(chart.total, 60);
	assert.equal(chart.bars.length, MODEL_USAGE_BARS);
	assert.deepEqual(chart.bars[0], { total: 40, cacheRead: 21 }, "completion exactly on the cutoff is included");
	assert.deepEqual(chart.bars.at(-1), { total: 20, cacheRead: 7 });
	assert.equal(result.refreshAfterMs, 1000, "simultaneous cutoff expiries are coalesced");
	const next = await collectModelStretch(fixture.source, current, ctx, now + 1);
	assert.equal(next.histogram?.total, 20, "a completion before the advanced cutoff no longer counts");
	assert.equal(next.histogram?.start, now - 2);
	assert.equal(next.refreshAfterMs, 3001, "temporarily future samples can become eligible on a later read");
});

it("excludes future completions, can expire to empty and preserves the independent page-cap signal", async () => {
	const now = 3 * MODEL_USAGE_WINDOW_MS;
	const cutoff = now - MODEL_USAGE_WINDOW_MS;
	const fixture = history([
		entry(now - 2_000, 10, current, main, { durationMs: 5_000 }),
		entry(cutoff - 2, 20, current, main, { cacheRead: 10 }),
	]);
	assert.equal((await collectModelStretch(fixture.source, current, ctx, now)).histogram?.total, 20);
	assert.deepEqual(await collectModelStretch(fixture.source, current, ctx, now + 500), {
		histogram: null,
		partial: false,
		refreshAfterMs: 2500,
	});
	const expired = history(Array.from({ length: 270 }, (_, i) => entry(cutoff - 10_000 - i * 1000, 3)));
	assert.deepEqual(await collectModelStretch(expired.source, current, ctx, now), {
		histogram: null,
		partial: true,
		refreshAfterMs: null,
	});
	assert.equal(expired.calls(), 4);
});

it("invalidates cached model samples after each generation and keeps warm readings owner-only", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "subscription-model-usage-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	await stagePlugin(root, "subscriptions");
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const as = await owner(server, ctx);
		const ownerClient = await server.client(as, ctx);
		const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
		const provider = await testModelProvider(
			server,
			{ workspace: pi, by: as, script: ["A committed model answer.", "A second committed model answer."] },
			ctx,
		);
		const selection = { provider, model: ids.model("faux-1") };
		const { workspace } = await server.host.root(
			async (call) =>
				makeWorkspace(
					await call.get(Things, {}),
					SessionWorkspace,
					{
						workspace: pi,
						name: "Token series fixture",
						by: { kind: "person", person: as.person },
						input: { model: { ...selection, thinking: "off" }, shared: true, location: null },
					},
					call,
				),
			ctx,
		);
		const scope = { session: sessionOf(workspace), conversation: ROOT_CONVERSATION };
		const guest = await server.client(
			await person(server, { name: "Reader", in: [workspace], role: "viewer" }, ctx),
			ctx,
		);
		await assert.rejects(
			guest.root((call) => call.get(SubscriptionsModelUsage, scope), ctx),
			/Owner/i,
		);
		await assert.rejects(
			ownerClient.root((call) => call.get(SubscriptionsModelUsageWorker, scope), ctx),
			/server only|not admitted/i,
		);
		await ownerClient.root(async (call) => {
			const usage = await call.get(SubscriptionsModelUsage, scope);
			assert.deepEqual(await usage.stretch(selection, call), {
				histogram: null,
				partial: false,
				refreshAfterMs: null,
			});
			const watch = await usage.revision.watch(call);
			try {
				await until(usage.revision, (value) => value > 0, call);
				const feed = await call.get(AgentConversation, scope);
				assert.ok(feed.submit);
				// With the conversation followed, prime an empty sample cache, then a non-empty cache.
				assert.equal((await usage.stretch(selection, call))?.histogram, null);
				let previous = 0;
				for (const generation of [1, 2]) {
					const revision = watch.value;
					await feed.submit(
						{ parts: ["Answer this fixture"], whenBusy: "followUp", requestId: `usage-fixture-${generation}` },
						call,
					);
					await until(usage.revision, (value) => value > revision, call);
					const before = previous;
					for (let retry = 0; retry < 80; retry++) {
						const result = await usage.stretch(selection, call);
						const total = result?.histogram?.total ?? 0;
						if (total > before) {
							assert.equal(result?.partial, false);
							previous = total;
							break;
						}
						await new Promise((done) => setTimeout(done, 50));
					}
					assert.ok(previous > before, `generation ${generation} must invalidate the previous samples`);
					assert.equal((await usage.stretch(selection, call))?.histogram?.total, previous);
				}
				await assert.rejects(
					guest.root((otherCall) => otherCall.get(SubscriptionsModelUsage, scope), ctx),
					/Owner/i,
				);
				const unrelated = await usage.stretch({ ...selection, model: ids.model("other") }, call);
				assert.equal(unrelated?.histogram, null, "a warm cache stays scoped to the requested model");
			} finally {
				await watch.stop();
			}
		}, ctx);
	} finally {
		await server.close(ctx);
	}
});
