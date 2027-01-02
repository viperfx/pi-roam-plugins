// Steward worker facet: a thin proxy shell. It forwards each request
// (model, context, options) to the server facet through StewardProxy and
// replays the stream events that come back. Upstream credentials, the
// classifier and pool configuration never reach this facet. The upstream call,
// Auto routing and the classifier all run server-side.
import {
	BACKGROUND_CONTEXT,
	type Ctx,
	contribute,
	defineFacet,
	type PiRoamPrincipal,
	type Reference,
} from "@earendil-works/pi-roam/v1";
import type { ModelId } from "@earendil-works/pi-roam/v1/providers";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	createProvider,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { replayStewardHistory } from "./attribution.ts";
import { serveBroker } from "./broker.worker.ts";
import { StewardModels, StewardProxy } from "./contract.ts";
import { STEWARD_THING_ENV } from "./model.ts";
import { stewardPlugin } from "./plugin.ts";
import { relayStewardEvents } from "./relay.ts";
import { routeTags } from "./route-tag.worker.ts";
import { boundedTranscript } from "./transcript.ts";
import { INVALID_WIRE_MESSAGE, StewardWorkerStream } from "./wire.ts";

let worker: WorkerRuntime | undefined;

async function server<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	if (!worker) throw new Error("Steward: worker not ready");
	return worker.host.root(fn, BACKGROUND_CONTEXT);
}

function proxy<T>(meta: string, call: (ref: Reference<typeof StewardProxy>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>) {
	// Host.root scopes ctx.get references and releases them when each RPC settles.
	return server(async (ctx) => call(await ctx.get(StewardProxy, { meta }), ctx));
}

const SAFE_ERRORS = new Set([
	"Steward: missing routing marker; authorize through the steward first",
	"Steward: request transcript is not JSON or exceeds the size limit",
	"Steward: stream ended without a final result",
	INVALID_WIRE_MESSAGE,
]);

function workerError(error: unknown, aborted: boolean): string {
	if (aborted) return "Steward: request aborted";
	if (error instanceof Error && SAFE_ERRORS.has(error.message)) return error.message;
	return "Steward: upstream request failed";
}

function streamMeta(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
	const stream = createAssistantMessageEventStream();
	void (async () => {
		const env = { ...(options?.env ?? {}) };
		const meta = env[STEWARD_THING_ENV] ?? "";

		try {
			if (!meta) throw new Error("Steward: missing routing marker; authorize through the steward first");
			if (options?.signal?.aborted) throw new Error("Steward: request aborted");
			// The SDK has already folded the system prompt and tool declarations into
			// system messages (including later tool additions and removals). Keep the
			// transcript intact; rebuilding it from only user/assistant turns loses that state.
			const transcript = boundedTranscript(replayStewardHistory(context));
			// Only plain data crosses; the server allowlists again and supplies
			// the upstream auth itself.
			const { signal: _signal, env: _env, apiKey: _apiKey, headers: _headers, ...plainOptions } = options ?? {};
			const reader = new StewardWorkerStream(
				{ api: model.api, provider: model.provider, model: model.id },
				(event) => stream.push(event),
			);
			await relayStewardEvents(
				{
					start: () =>
						proxy(meta, (ref, ctx) =>
							ref.start({ model: model.id as ModelId, context: transcript, options: plainOptions }, ctx),
						),
					poll: (requestId, cursor) => proxy(meta, (ref, ctx) => ref.events({ requestId, cursor }, ctx)),
					cancel: (requestId) => proxy(meta, (ref, ctx) => ref.cancel({ requestId }, ctx)),
					receive: (event) => reader.accept(event),
				},
				options?.signal,
			);
			stream.end();
		} catch (error) {
			const aborted = options?.signal?.aborted ?? false;
			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: aborted ? "aborted" : "error",
				errorMessage: workerError(error, aborted),
				timestamp: Date.now(),
			};
			stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: output });
			stream.end();
		}
	})();
	return stream;
}

export default defineFacet((host, self) => {
	serveBroker(host, self);
	thingHarness(self, StewardModels);
	contribute(host, stewardPlugin.id("runtime"), (part) => {
		routeTags(part);
		const runtime = part.registry(WorkerRuntime);
		part.open(
			async () => {
				worker = runtime.value;
			},
			() => {
				worker = undefined;
			},
		);
	});
	self.contribute(ModelProviderCode, [
		{
			kind: "rcarmo.steward.models" as never,
			load: async () =>
				createProvider({
					id: "rcarmo.steward",
					name: "Steward",
					auth: { apiKey: { name: "Steward", resolve: async () => ({ auth: {} }) } },
					models: [],
					api: { stream: streamMeta, streamSimple: streamMeta },
				}),
		},
	]);
});
