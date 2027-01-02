import { once } from "node:events";
import { createConnection } from "node:net";
// Disposable broker proof. Payload and response remain in this worker's memory;
// only a random request id is stored by Durable. This is not yet a production
// streaming interface and must not be used by StewardProxy.
import {
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	constant,
	contribute,
	deny,
	type FacetHost,
	type FacetSelf,
	type JsonValue,
	type KindName,
	type PiRoamPrincipal,
	type RegistryValue,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import {
	defineExtension,
	defineTask,
	type TaskId,
	type TranscriptContext,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	type InterfaceHeld,
	type OpenHarness,
	SessionHarness,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { StewardBroker } from "./broker.contract.ts";
import { effectiveDispatch } from "./broker.effective.worker.ts";
import { LocalFrames, MAX_LOCAL_REQUEST_BYTES } from "./broker.local-wire.ts";
import { stewardPlugin } from "./plugin.ts";
import { jsonBytes, MAX_CONTEXT_BYTES, sanitizeOptions } from "./proxy.ts";

type Pending = {
	provider: string;
	model: string;
	context: TranscriptContext;
	options?: Record<string, unknown>;
	allowFetch?: boolean;
	kind: KindName;
	failed?: "not-offered" | "runtime-failed";
	stream?: {
		events: { value: { event: JsonValue } | { secrets: string[] } | { endpoint: string }; bytes: number }[];
		done: boolean;
		bytes: number;
		task?: TaskId;
		expires?: ReturnType<typeof setTimeout>;
	};
};

export function serveBroker(host: FacetHost<PiRoamPrincipal>, _self: FacetSelf) {
	let held: readonly InterfaceHeld<typeof ModelProvider>[] = [];
	thingHarness(_self, ModelProvider, (things) => {
		held = things;
		return {};
	});
	const pending = new Map<string, Pending>();
	let dispatch:
		| ((
				request: Pending,
				note: (values: readonly string[]) => void,
				emit: (event: unknown) => void,
				endpoint: (value: string) => void,
				ctx: Context,
		  ) => Promise<void>)
		| undefined;
	const Task = defineTask<{ id: string }, { phase: "run" }, null>({
		name: stewardPlugin.id("broker-proof-task"),
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, ctx) => {
				const request = pending.get(task.input.id);
				if (request) {
					try {
						let model = runtime.models.getModel(request.provider, request.model);
						const until = Date.now() + 5_000;
						while (!model && Date.now() < until && !ctx.abortSignal?.aborted) {
							await new Promise((resolve) => setTimeout(resolve, 25));
							model = runtime.models.getModel(request.provider, request.model);
						}
						if (!model || model.provider !== request.provider || model.id !== request.model) {
							request.failed = "not-offered";
							return runtime.commit(
								() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
								ctx,
							);
						}
						if (request.stream) {
							const stream = request.stream;
							const enqueue = (value: { event: JsonValue } | { secrets: string[] } | { endpoint: string }) => {
								const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
								if (stream.events.length >= 512 || stream.bytes + bytes > 1_000_000)
									throw new Error("buffer limit");
								stream.events.push({ value, bytes });
								stream.bytes += bytes;
							};
							const seen = new Set<string>();
							let describedAuth = false;
							const noteSecrets = (candidates: readonly string[]) => {
								const fresh = candidates.filter((value) => !seen.has(value));
								for (const value of fresh) seen.add(value);
								if (seen.size > 256 || [...seen].reduce((n, value) => n + value.length, 0) > 65536)
									throw new Error("secret limit");
								if (!describedAuth || fresh.length) enqueue({ secrets: fresh });
								describedAuth = true;
							};
							if (!dispatch) throw new Error("provider code unavailable");
							await dispatch(
								request,
								noteSecrets,
								(event) => {
									const raw =
										event && typeof event === "object" && "type" in event && event.type === "error"
											? { type: "error" }
											: event;
									enqueue({ event: JSON.parse(JSON.stringify(raw)) as JsonValue });
								},
								(value) => enqueue({ endpoint: value }),
								ctx,
							);
						}
					} catch {
						request.failed = "runtime-failed";
					} finally {
						if (request.stream) request.stream.done = true;
					}
				}
				return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
			},
		},
		abort: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
	});
	let source: RegistryValue<OpenHarness | undefined> | undefined;
	contribute(host, stewardPlugin.id("broker-proof"), (part) => {
		const harness = part.registry(SessionHarness);
		const runtime = part.registry(WorkerRuntime);
		const codes = part.registry(ModelProviderCode);
		part.contribute(HarnessPlugins, [
			defineExtension({ name: stewardPlugin.id("broker-proof-extension"), tasks: [Task] }),
		]);
		part.open(
			async () => {
				source = harness;
				dispatch = async (request, note, emit, endpoint, ctx) => {
					if (!request.kind) throw new Error("provider kind unavailable");
					await effectiveDispatch(
						runtime.value,
						codes,
						{
							provider: request.provider as never,
							model: request.model as never,
							kind: request.kind,
							context: request.context,
							options: request.options,
							allowFetch: request.allowFetch === true,
						},
						{ secrets: note, event: emit, endpoint },
						ctx,
						() => held,
					);
				};
				return harness;
			},
			async (value) => {
				if (source === value) {
					source = undefined;
					dispatch = undefined;
				}
			},
		);
	});
	const startStream = async (
		{
			provider,
			model,
			context,
			options,
			allowFetch,
			kind,
		}: { provider: string; model: string; context: unknown; options?: unknown; allowFetch?: boolean; kind: string },
		ctx: Context,
	) => {
		if (
			pending.size >= 4 ||
			jsonBytes(context) < 0 ||
			jsonBytes(context) > MAX_CONTEXT_BYTES ||
			!context ||
			typeof context !== "object" ||
			!("messages" in context) ||
			!Array.isArray(context.messages) ||
			!source
		)
			throw new Error("broker request refused");
		const open = await until(source, (value) => value !== undefined && !value.closing, ctx);
		if (!open) throw new Error("broker not ready");
		await open.ready(ctx);
		const id = crypto.randomUUID();
		const stream: NonNullable<Pending["stream"]> = { events: [], done: false, bytes: 0 };
		pending.set(id, {
			provider,
			model,
			context: context as unknown as TranscriptContext,
			options: sanitizeOptions(options),
			allowFetch: allowFetch === true,
			kind: kind as KindName,
			stream,
		});
		try {
			const root = await open.durable.root(ctx);
			stream.task = await root.commit(
				(tx) =>
					tx.createTask(
						Task,
						{ id },
						{ ownership: { kind: "conversation" }, background: true, abandonOnRestart: true },
					),
				ctx,
			);
			stream.expires = setTimeout(() => {
				pending.delete(id);
				if (stream.task) void open.durable.abortTask(stream.task, BACKGROUND_CONTEXT).catch(() => {});
			}, 30 * 60_000);
			stream.expires.unref?.();
			return { id };
		} catch (error) {
			pending.delete(id);
			throw error;
		}
	};
	host.serve(
		StewardBroker,
		() => ({
			localProof: async ({ path, challenge }, ctx) => {
				if (process.platform === "win32" || !path.startsWith("/") || challenge.length < 32)
					throw new Error("local broker unavailable");
				const socket = createConnection(path);
				const frames = new LocalFrames(socket, MAX_LOCAL_REQUEST_BYTES);
				const disconnected = new AbortController();
				socket.once("close", () => disconnected.abort());
				const signal = AbortSignal.any([disconnected.signal, ...(ctx.abortSignal ? [ctx.abortSignal] : [])]);
				const localCtx = withAbortSignal(signal, ctx);
				try {
					await once(socket, "connect", { signal });
					frames.write({ challenge });
					const input = await frames.next(signal);
					if (
						!input ||
						typeof input !== "object" ||
						!("provider" in input) ||
						!("model" in input) ||
						!("context" in input) ||
						typeof input.provider !== "string" ||
						typeof input.model !== "string" ||
						!("kind" in input) ||
						typeof input.kind !== "string" ||
						!("stream" in input) ||
						input.stream !== true
					)
						throw new Error("invalid local request");
					const args = {
						provider: input.provider,
						model: input.model,
						context: input.context,
						options: "options" in input ? input.options : undefined,
						allowFetch: "allowFetch" in input && input.allowFetch === true,
						kind: input.kind,
					};
					{
						const { id } = await startStream(args, localCtx);
						const req = pending.get(id);
						const stream = req?.stream;
						if (!stream) throw new Error("local stream unavailable");
						try {
							for (;;) {
								signal.throwIfAborted();
								if (socket.destroyed) throw new Error("local socket closed");
								while (stream.events.length) {
									const frame = stream.events.shift()!;
									stream.bytes -= frame.bytes;
									if (!frames.write(frame.value)) await once(socket, "drain", { signal });
								}
								if (stream.done) {
									if (req.failed) throw new Error("local stream failed");
									break;
								}
								await new Promise((resolve) => setTimeout(resolve, 10));
							}
							const open = source?.value;
							if (!open || !stream.task) throw new Error("local stream unavailable");
							const settled = await open.durable.waitForTask(stream.task, localCtx);
							if (settled.state.outcome.status !== "completed") throw new Error("local stream failed");
							frames.write({ done: true, taskInput: settled.input });
						} finally {
							pending.delete(id);
							if (stream.expires) clearTimeout(stream.expires);
							const open = source?.value;
							if (stream.task && open) {
								const cleanup = withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT);
								await open.durable.abortTask(stream.task, cleanup);
								await open.durable.waitForTask(stream.task, cleanup);
							}
						}
					}
					socket.end();
					return { ok: true };
				} finally {
					if (!socket.writableEnded) socket.destroy();
				}
			},
		}),
		{
			admit: (_params, principal) =>
				constant(principal?.kind === "server" ? allow({}) : deny("broker: server only")),
		},
	);
}
