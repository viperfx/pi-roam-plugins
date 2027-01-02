import {
	awaitWithContext,
	type Context,
	contribute,
	defineFacet,
	obj,
	oneOf,
	opt,
	type Reference,
	str,
	until,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	Connection,
	chord,
	connectionFetch,
	defineExtension,
	openProcess,
	RemoteExecutionEnv,
	remoteUploadsDir,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { answered, defineTool, HarnessPlugins, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { REFRESH_SCALES } from "../../shared/resource-dashboard/refresh.ts";
import { Hydra, type HydraId } from "./contract.ts";
import { LinkMetrics, Report } from "./metrics.ts";
import { Targets } from "./own.ts";
import { serveHydraPane } from "./pane-worker.ts";
import { hydraPlugin } from "./plugin.ts";
import { contributeProvisionTools } from "./provision.worker.ts";
import { stream } from "./transport.ts";

const AUTHORITY_MS = 5_000;
const MAX_TARGETS = 32;

type Channel = {
	readonly context: Context;
	readonly stop: AbortController;
	readonly target: Reference<typeof Targets>;
	readonly connection: Connection;
	readonly http: ReturnType<typeof connectionFetch>;
};

// A pool belongs to one authenticated worker host, not to the tool call that happened to create an entry.
function sessions(host: WorkerRuntime["host"], lifetime: Context) {
	const live = new Map<string, Channel>();
	const closing = new Set<Promise<void>>();
	let closed = false;

	function discard(key: string, entry: Channel) {
		if (live.get(key) !== entry) return;
		live.delete(key);
		entry.stop.abort();
		entry.target.release();
		entry.http.close();
		const end = entry.connection.close();
		closing.add(end);
		void end.then(
			() => closing.delete(end),
			() => closing.delete(end),
		);
	}

	function create(key: string, machine: MachineId, workspace: WorkspaceId): Channel {
		if (live.size + closing.size >= MAX_TARGETS) throw new Error("Too many Hydra targets on this worker");
		const stop = new AbortController();
		const context = withAbortSignal(stop.signal, lifetime);
		const target = host.hold(
			Targets,
			{ machine: machine as HydraId, workspace, binding: crypto.randomUUID() },
			context,
		);
		const connection = new Connection({
			transport: async (token, events, signal) => {
				const active = withAbortSignal(signal, context);
				const path = await target.open(withAbortSignal(AbortSignal.timeout(AUTHORITY_MS), active));
				active.abortSignal!.throwIfAborted();
				return stream(path, "", token, events, active.abortSignal!);
			},
		});
		const entry = { context, stop, target, connection, http: connectionFetch(connection) };
		live.set(key, entry);
		// Close old environments on loss of the authority binding, not merely when the next operation happens to ask.
		// This deadline only applies to the first bind. Keep one watch so there is no gap between bind and revocation.
		const first = new AbortController();
		const timer = setTimeout(() => first.abort(), AUTHORITY_MS);
		timer.unref();
		let bound = false;
		const ended = () => {
			clearTimeout(timer);
			discard(key, entry);
		};
		void until(
			target.state,
			(state) => {
				if (state.kind === "live") {
					bound = true;
					clearTimeout(timer);
					return false;
				}
				return bound || state.kind !== "loading";
			},
			withAbortSignal(first.signal, context),
		).then(ended, ended);
		return entry;
	}

	return {
		async get(machine: MachineId, workspace: WorkspaceId, ctx: Context) {
			ctx.abortSignal?.throwIfAborted();
			lifetime.abortSignal?.throwIfAborted();
			if (closed) throw new Error("Hydra worker closed");
			const key = JSON.stringify([machine, workspace]);
			const entry = live.get(key) ?? create(key, machine, workspace);
			const signal = AbortSignal.any([entry.context.abortSignal!, AbortSignal.timeout(AUTHORITY_MS)]);
			const checked = withAbortSignal(signal, ctx);
			if (!(await entry.target.check(checked))) {
				discard(key, entry);
				throw new Error("Hydra access denied");
			}
			checked.abortSignal!.throwIfAborted();
			return entry;
		},
		async close() {
			closed = true;
			for (const [key, entry] of live) discard(key, entry);
			await Promise.all(closing);
		},
	};
}

export default defineFacet((host, self) => {
	serveHydraPane(host);
	contributeProvisionTools(host);
	thingHarness(self, Hydra);
	contribute(host, hydraPlugin.id("link-tools"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		part.contribute(HarnessPlugins, [
			defineExtension({
				name: hydraPlugin.id("link-tools"),
				namespace: {
					name: "rcarmo__hydra__link",
					description: "Read link status and bounded history for a Hydra machine.",
				},
				tools: [
					defineTool({
						name: "rcarmo__hydra__link__read",
						description:
							"Read the current Hydra transport and its rolling window of link averages. Requires Work on the named Hydra machine. Does not run commands or establish a work channel.",
						parameters: obj({
							machine: str<HydraId>({ min: 1, max: 128 }),
							scale: opt(oneOf(...REFRESH_SCALES)),
						}),
						structuredOutputSchema: Report,
						replay: "safe",
						execute: async ({ machine, scale = "hour" }, _api, context) =>
							answered(
								await chord(
									async (ctx) => {
										const ref = await ctx.get(LinkMetrics, {
											workspace: runtime.value.session,
											machine,
											scale,
										});
										try {
											return await until(ref.report, (report) => report.path !== "loading", ctx);
										} finally {
											ref.release();
										}
									},
									withAbortSignal(AbortSignal.timeout(AUTHORITY_MS), context),
								),
							),
					}),
				],
			}),
		]);
	});
	contribute(host, hydraPlugin.id("envs"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const pool = part.open(
			async (context) => sessions(runtime.value.host, context),
			(p) => p.close(),
		);
		part.contribute(MachineEnvs, [
			{
				kind: Hydra.name,
				env: async (m, w, location, c) => {
					if (location.machine !== m) throw new Error("Hydra location belongs to another machine");
					return new RemoteExecutionEnv({
						connection: (await pool.value.get(m, w, c)).connection,
						id: `rcarmo.hydra:${m}`,
						cwd: location.folder,
					});
				},
				process: async (m, w, location, options, c) => {
					if (location.machine !== m) throw new Error("Hydra location belongs to another machine");
					const { connection } = await pool.value.get(m, w, c);
					c.abortSignal?.throwIfAborted();
					const opening = openProcess(connection, { ...options, cwd: location.folder });
					try {
						return await awaitWithContext(opening, c);
					} catch (error) {
						// pi-env's openProcess has no signal. If the caller leaves during start, kill a late process.
						if (c.abortSignal?.aborted)
							void opening.then(
								(process) => {
									void process.exited.catch(() => {});
									process.close();
								},
								() => {},
							);
						throw error;
					}
				},
				fetch: async (m, w, input, init, c) => {
					const request = new Request(input, init);
					const { http } = await pool.value.get(m, w, withAbortSignal(request.signal, c));
					request.signal.throwIfAborted();
					return http.fetch(request);
				},
				uploads: async (m, w, c) =>
					remoteUploadsDir(await (await pool.value.get(m, w, c)).connection.info(c.abortSignal)),
			},
		]);
	});
});
