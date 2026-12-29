import {
	allow,
	type Context,
	constant,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
	reportError,
} from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
	AssistantEntry,
	type AssistantMessage,
	type Conversation,
	type Cursor,
	defineDoc,
	GenerationTask,
	hook,
	UsageDoc,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	MODEL_USAGE_BARS,
	MODEL_USAGE_WINDOW_MS,
	type ModelUsageStretch,
	SubscriptionsModelUsageWorker,
} from "./model-usage.ts";

const PAGE = 64;
const PAGES = 4;
const MAX_DATE = 8_640_000_000_000_000;
type Sample = { start: number; end: number; tokens: number; cacheRead: number };
type SampledRun = { samples: Sample[]; partial: boolean };
const CLIP_REFRESH_MS = 15_000;

const MAX_IDENTITIES = PAGE * PAGES;
type RequestIdentity = { provider: string; model: string };
const RequestIdentityDoc = defineDoc<{ requests: Record<string, RequestIdentity> }>({
	kind: "rcarmo.subscriptions.model-request-identities",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({ requests: {} }),
});

const identityKey = (taskId: number, reply: AssistantMessage) =>
	JSON.stringify([taskId, reply.timestamp, reply.model, reply.provider]);

/** A provider adapter can report its family name instead of the selected provider Thing's ID. */
export const recordRequestIdentity = (current: () => OpenHarness | undefined) =>
	hook(GenerationTask, {
		async afterResponse(reply, api, ctx) {
			if (reply.stopReason === "error" || reply.stopReason === "aborted") return;
			const open = current();
			if (!open || open.closing) return;
			try {
				const task = await open.durable.getTask(api.taskId, ctx);
				const checkpoint = task?.state.checkpoint;
				if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint) || !("model" in checkpoint))
					return;
				const model = checkpoint.model;
				if (
					!model ||
					typeof model !== "object" ||
					Array.isArray(model) ||
					!("provider" in model) ||
					!("modelId" in model)
				)
					return;
				if (typeof model.provider !== "string" || typeof model.modelId !== "string") return;
				const provider = model.provider;
				const modelId = model.modelId;
				// Provider name or model aliases alone cannot identify the account. Save the exact request reference.
				if (provider === reply.provider && modelId === reply.model) return;
				const key = identityKey(api.taskId, reply);
				await open.durable.commit(async (tx) => {
					const data = await tx.doc(RequestIdentityDoc, api.conversationId);
					data.requests[key] = { provider, model: modelId };
					const keys = Object.keys(data.requests);
					for (const old of keys.slice(0, Math.max(0, keys.length - MAX_IDENTITIES))) delete data.requests[old];
				}, ctx);
			} catch (error) {
				if (!ctx.abortSignal?.aborted) reportError("subscriptions: record model request identity", error, ctx);
			}
		},
	});

function makeHistogram({ samples, partial }: SampledRun, now: number): ModelUsageStretch {
	const cutoff = Math.max(0, now - MODEL_USAGE_WINDOW_MS);
	const inWindow: Sample[] = [];
	let next = Infinity;
	let earliest = Infinity;
	let end = 0;
	for (const sample of samples) {
		if (sample.end < cutoff) continue;
		if (sample.end > now) {
			// A slightly ahead completion may become valid as the clocks catch up. Never draw future time.
			if (sample.end - now <= MODEL_USAGE_WINDOW_MS) next = Math.min(next, sample.end);
			continue;
		}
		inWindow.push(sample);
		earliest = Math.min(earliest, sample.start);
		end = Math.max(end, sample.end);
		next = Math.min(next, sample.end + MODEL_USAGE_WINDOW_MS + 1);
	}
	if (earliest !== Infinity) {
		// When the oldest request overlaps the window, advance the clipped start periodically until it expires.
		const clipsAt = earliest + MODEL_USAGE_WINDOW_MS + 1;
		next = Math.min(next, clipsAt > now ? clipsAt : now + CLIP_REFRESH_MS);
	}
	// Coalesce clustered expiries; the client never needs to poll for an already empty, expired run.
	const refreshAfterMs = next === Infinity ? null : Math.max(1000, Math.min(MODEL_USAGE_WINDOW_MS, next - now));
	if (inWindow.length === 0) return { histogram: null, partial, refreshAfterMs };
	const start = Math.max(earliest, cutoff);
	const span = end - start;
	const count = Math.max(1, Math.min(MODEL_USAGE_BARS, Math.ceil(span / 1000)));
	const bars = Array.from({ length: count }, () => ({ total: 0, cacheRead: 0 }));
	let total = 0;
	// Attribute each confirmed reply to its completion interval. Empty intervals keep their space on the axis.
	for (const sample of inWindow) {
		const bin = span === 0 ? 0 : Math.min(count - 1, Math.floor(((sample.end - start) / span) * count));
		const bar = bars[bin]!;
		const tokens = Math.min(sample.tokens, Number.MAX_SAFE_INTEGER - bar.total);
		bar.total += tokens;
		bar.cacheRead += Math.min(sample.cacheRead, tokens);
		total = Math.min(Number.MAX_SAFE_INTEGER, total + sample.tokens);
	}
	return { histogram: { start, end, bars, total }, partial, refreshAfterMs };
}

/** Walk the actual request suffix, newest first. Returning to a model starts a new stretch. */
async function readSamples(
	conversation: Pick<Conversation, "entries" | "id">,
	selection: RequestIdentity,
	ctx: Context,
	identities?: Readonly<Record<string, RequestIdentity>>,
): Promise<SampledRun> {
	const samples: Sample[] = [];
	let cursor: Cursor | undefined;
	for (let page = 0; page < PAGES; page++) {
		ctx.abortSignal?.throwIfAborted();
		const read = await conversation.entries({ order: "descending" }, PAGE, cursor, ctx);
		ctx.abortSignal?.throwIfAborted();
		for (const record of read.items) {
			if (record.conversationId !== conversation.id) return { samples, partial: false };
			// Only Durable's committed reply entry represents a model request. Other entries can carry copied context.
			if (!AssistantEntry.is(record)) continue;
			const message = record.model?.[0];
			if (message?.role !== "assistant") continue;
			if (message.stopReason !== "stop" && message.stopReason !== "length" && message.stopReason !== "toolUse")
				continue;
			const identity =
				(record.byTaskId === undefined ? undefined : identities?.[identityKey(record.byTaskId, message)]) ??
				message;
			if (identity.provider !== selection.provider || identity.model !== selection.model)
				return { samples, partial: false };
			const usage = message.usage;
			const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
			const start = message.timestamp;
			const duration = message.durationMs ?? 0;
			if (
				Number.isSafeInteger(tokens) &&
				tokens > 0 &&
				Number.isSafeInteger(start) &&
				start >= 0 &&
				start <= MAX_DATE
			) {
				const end = Math.min(MAX_DATE, start + (Number.isFinite(duration) ? Math.max(0, Math.round(duration)) : 0));
				const cacheRead =
					Number.isSafeInteger(usage.cacheRead) && usage.cacheRead >= 0 && usage.cacheRead <= tokens
						? usage.cacheRead
						: 0;
				samples.push({ start, end, tokens, cacheRead });
			}
		}
		cursor = read.next;
		if (cursor === undefined) return { samples, partial: false };
	}
	return { samples, partial: true };
}

export async function collectModelStretch(
	conversation: Pick<Conversation, "entries" | "id">,
	selection: RequestIdentity,
	ctx: Context,
	now: number,
): Promise<ModelUsageStretch> {
	return makeHistogram(await readSamples(conversation, selection, ctx), now);
}

export function serveModelUsageWorker(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		SubscriptionsModelUsageWorker,
		({ conversation }, _principal, _admitted, self) => {
			const id = conversationId(conversation);
			const harness = self.registry(SessionHarness);
			const revision = self.writable(0);
			let observed: OpenHarness | undefined;
			// Keep one bounded numeric run per live conversation/revision. Clock-only refreshes rebin it locally.
			let cached:
				| { open: OpenHarness; revision: number; provider: string; model: string; run: SampledRun }
				| undefined;
			self.onLive(async (ctx) => {
				let sequence = 0;
				let observer: { detach(): void } | undefined;
				let attached: OpenHarness | undefined;
				const attach = (open: OpenHarness | undefined) => {
					if (open === attached) return;
					observer?.detach();
					cached = undefined;
					attached = open;
					observer =
						open && !open.closing
							? open.durable.observeCommits({
									advance: ({ changes }) => {
										if (
											changes.some(
												(ch) =>
													(ch.type === "document" &&
														(ch.record.kind === UsageDoc.definition.kind ||
															ch.record.kind === RequestIdentityDoc.definition.kind) &&
														ch.conversationId === id) ||
													(ch.type === "entry" &&
														ch.value.conversationId === id &&
														AssistantEntry.is(ch.value)),
											)
										) {
											revision.set(++sequence);
										}
									},
									end: () => {},
								})
							: undefined;
					observed = observer ? open : undefined;
					revision.set(++sequence);
				};
				const watch = await harness.watch(ctx);
				try {
					watch.start(async () => attach(harness.value));
					attach(harness.value);
					await new Promise<void>((done) => {
						if (ctx.abortSignal?.aborted) done();
						else ctx.abortSignal?.addEventListener("abort", () => done(), { once: true });
					});
				} finally {
					observer?.detach();
					observed = undefined;
					cached = undefined;
					await watch.stop();
				}
			});
			return {
				revision: self.derive([revision], ([value]) => value),
				stretch: async (selection, ctx) => {
					const open = harness.value;
					if (!open || open.closing) return null;
					const atRevision = revision.value;
					const { provider, model } = selection;
					if (
						cached?.open === open &&
						cached.revision === atRevision &&
						cached.provider === provider &&
						cached.model === model
					) {
						return makeHistogram(cached.run, Date.now());
					}
					const source = await open.durable.conversation(id, ctx);
					if (!source) return null;
					const identities = await open.durable.snapshot(RequestIdentityDoc, id, ctx);
					const run = await readSamples(source, selection, ctx, identities?.requests);
					if (observed === open && harness.value === open && !open.closing && revision.value === atRevision) {
						cached = { open, revision: atRevision, provider, model, run };
					}
					return makeHistogram(run, Date.now());
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? allow({}) : deny("Server only")) },
	);
}
