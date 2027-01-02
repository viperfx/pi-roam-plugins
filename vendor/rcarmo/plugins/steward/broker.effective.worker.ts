// Focused same-dispatch prototype. It runs only in the authenticated broker's
// own worker. This direct-dispatch path still requires a native-parity review.

import type { TableItem } from "@earendil-works/pi-roam/v1";
import {
	type Context,
	type KindName,
	lit,
	method,
	obj,
	plugin,
	type RegistryValue,
	Server,
	str,
	union,
	unknown,
	until,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	ModelId,
	type ModelProvider,
	ProviderId,
	type RequestAuth,
	SessionModels,
} from "@earendil-works/pi-roam/v1/providers";
import {
	type Api,
	type AssistantMessageEvent,
	anthropicMessagesApi,
	clampThinkingLevel,
	googleGenerativeAIApi,
	type Model,
	mergeHeaders,
	mistralConversationsApi,
	normalizeContext,
	openAICompletionsApi,
	openAIResponsesApi,
	type Provider,
	type ProviderStreams,
	type SimpleStreamOptions,
	type TranscriptContext,
	type WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import type { InterfaceHeld } from "@earendil-works/pi-roam/v1/worker/harness";
import type { ModelProviderRequests } from "@earendil-works/pi-roam/v1/worker/providers";
import { authorizedSnapshot } from "./broker.snapshot.worker.ts";
import { observedHeaders, verifiedFetchApi } from "./fetch-observer.ts";
import { sanitizeOptions, secretsOfAuth } from "./proxy.ts";

// Same static contract already used by the shipped Dream/Notify plugins. It is
// deliberately only reached as this broker session's worker, never server root.
const WorkerDefinitions = plugin("pi.providers").remote("worker-definitions", {
	version: 1,
	params: { workspace: WorkspaceId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		definition: method(
			obj({ provider: ProviderId, model: ModelId }),
			union([
				obj({ kind: lit("bound"), definition: unknown(), revision: str() }),
				obj({ kind: lit("plain"), definition: unknown() }),
			]),
		),
	},
	ticks: { worker: { gives: ["definition"] } },
});
const FALLBACK: Record<string, () => ProviderStreams> = {
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
	"anthropic-messages": anthropicMessagesApi,
	"google-generative-ai": googleGenerativeAIApi,
	"mistral-conversations": mistralConversationsApi,
};
type CodeTable = ReadonlyMap<KindName, TableItem<ModelProviderRequests>>;
type Request = {
	provider: ProviderId;
	model: ModelId;
	kind: KindName;
	context: TranscriptContext;
	options: unknown;
	allowFetch: boolean;
};
type Sinks = {
	secrets: (values: readonly string[]) => void;
	endpoint: (value: string) => void;
	event: (event: AssistantMessageEvent) => void;
};

/** Resolve, authorize and dispatch once under the broker worker's own Use. */
export async function effectiveDispatch(
	worker: WorkerRuntime,
	codes: RegistryValue<CodeTable>,
	request: Request,
	sinks: Sinks,
	context: Context,
	held: () => readonly InterfaceHeld<typeof ModelProvider>[],
): Promise<void> {
	await worker.host.root(async (ctx) => {
		const session = worker.session;
		const selected = held().find((value) => value.thing === request.provider && value.kind === request.kind);
		if (!selected || !selected.granted.has("use") || !selected.ref.granted.has("use") || !selected.ref.authorize)
			throw new Error("provider unavailable");
		const provider = selected.ref;
		const models = await ctx.get(SessionModels, { workspace: session, agents: "own" });
		await until(models.complete, Boolean, ctx);
		if (!models.providers.value.includes(request.provider) || !provider.granted.has("use") || !provider.authorize)
			throw new Error("provider unavailable");
		const defs = await ctx.get(WorkerDefinitions, { workspace: session });
		if (!defs.definition) throw new Error("definition unavailable");
		const codeEntry = codes.value.get(request.kind);
		if (!codeEntry) throw new Error("provider code unavailable");
		const adapter: Provider = await codeEntry.value.load();
		const chatModel = (raw: unknown): Model<Api> => {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("definition unavailable");
			const model = raw as Model<Api>;
			if (
				model.id !== request.model ||
				typeof model.api !== "string" ||
				typeof model.baseUrl !== "string" ||
				("type" in model && model.type !== undefined && model.type !== "chat")
			)
				throw new Error("definition unavailable");
			return model;
		};
		const { definition: before, auth } = await authorizedSnapshot<RequestAuth>({
			read: () => defs.definition!({ provider: request.provider, model: request.model }, ctx),
			authorize: (value) => {
				chatModel(value.definition);
				return provider.authorize!(
					value.kind === "bound" ? { model: request.model, revision: value.revision as never } : {},
					ctx,
				);
			},
			check: () => {
				if (
					codes.value.get(request.kind) !== codeEntry ||
					held().find((value) => value.thing === request.provider && value.kind === request.kind)?.ref !==
						provider ||
					!provider.granted.has("use") ||
					!models.providers.value.includes(request.provider)
				)
					throw new Error("provider changed");
			},
			signal: ctx.abortSignal,
		});
		const model = chatModel(before.definition);
		ctx.abortSignal?.throwIfAborted();
		// Native bound definitions move catalog headers to options; plain providers
		// retain model headers, and pi-ai overlays them on auth headers in options.
		const headers =
			before.kind === "bound"
				? mergeHeaders(model.headers, auth.auth.headers)
				: mergeHeaders(auth.auth.headers, model.headers);
		const sent = {
			...model,
			provider: adapter.id,
			baseUrl: auth.auth.baseUrl ?? model.baseUrl,
			...(before.kind === "bound" ? { headers: undefined } : {}),
		};
		const authForms = [
			...secretsOfAuth({ auth: { apiKey: auth.auth.apiKey, headers: auth.auth.headers } }),
			...secretsOfAuth({ auth: { headers } }),
			...secretsOfAuth({ auth: { headers: model.headers } }),
		];
		const values = new Set([
			...secretsOfAuth(auth),
			...authForms,
			...authForms.map((value) => value.trim()).filter(Boolean),
			...secretsOfAuth({ auth: { baseUrl: sent.baseUrl } }),
		]);
		sinks.secrets([...values]);
		const asked = sanitizeOptions(request.options) as SimpleStreamOptions;
		const level = clampThinkingLevel(sent, asked.reasoning ?? "off");
		const opts: SimpleStreamOptions = {
			...asked,
			signal: ctx.abortSignal,
			apiKey: auth.auth.apiKey,
			headers,
			env: auth.env,
			reasoning: level === "off" ? undefined : level,
			cacheRetention: asked.cacheRetention ?? provider.promptCache.value.retention,
			...(request.allowFetch && verifiedFetchApi(model.api)
				? {
						fetch: (
							input: Parameters<typeof globalThis.fetch>[0],
							init?: Parameters<typeof globalThis.fetch>[1],
						) => {
							const url = input instanceof Request ? input.url : String(input);
							const merged = new Headers(input instanceof Request ? input.headers : undefined);
							if (init?.headers)
								new Headers(init.headers).forEach((value, key) => {
									merged.set(key, value);
								});
							sinks.secrets(
								secretsOfAuth({ auth: { baseUrl: url, headers: observedHeaders(sent.api, merged) } }),
							);
							sinks.endpoint(url);
							return globalThis.fetch(input, init);
						},
					}
				: {}),
		};
		let code: ProviderStreams = adapter;
		if (before.kind === "bound") {
			const apis = new Set([...(adapter.chatApis ?? []), ...adapter.getModels().map((item) => item.api)]);
			if (!apis.has(sent.api)) {
				const fallback = FALLBACK[sent.api]?.();
				if (!fallback) throw new Error("provider API unavailable");
				code = fallback;
			}
		}
		const stream = code.streamSimple(sent, normalizeContext(request.context), opts);
		for await (const event of stream) {
			ctx.abortSignal?.throwIfAborted();
			if (!provider.granted.has("use")) throw new Error("provider unavailable");
			sinks.event(event);
		}
	}, context);
}
