import {
	awaitWithContext,
	type Context,
	contribute,
	type FacetHost,
	type PiRoamPrincipal,
	type Reference,
	until,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Connection, RemoteExecutionEnv, remoteUploadsDir, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { ContainerMachine, type ContainerMachineId } from "./machine-contract.ts";
import { PI_ENV } from "./machine-policy.ts";
import { openLocalStream } from "./machine-stream.worker.ts";
import { MachineTargets } from "./machine-targets.ts";
import { portainerPlugin } from "./plugin.ts";

const CHECK_MS = 5000;
const START_MS = 22000;
const denied = () => new Error("Portainer container Machine access denied");

type Channel = {
	life: AbortController;
	hold: Reference<typeof MachineTargets>;
	connection: Connection;
	begin: () => ReturnType<Connection["info"]>;
	idle: ReturnType<typeof setTimeout>;
};

function pool(runtime: WorkerRuntime, lifetime: Context) {
	const entries = new Map<string, Channel>();
	const draining = new Set<Promise<void>>();
	let closed = false;

	function discard(key: string, entry: Channel) {
		if (entries.get(key) !== entry) return;
		entries.delete(key);
		clearTimeout(entry.idle);
		entry.life.abort();
		entry.hold.release();
		const drain = entry.connection.close().catch(() => undefined);
		draining.add(drain);
		void drain.then(() => draining.delete(drain));
	}

	function bind(key: string, machine: MachineId, workspace: WorkspaceId) {
		if (entries.size + draining.size >= 16) throw denied();
		const life = new AbortController();
		const context = withAbortSignal(life.signal, lifetime);
		const hold = runtime.host.hold(
			MachineTargets,
			{ machine: machine as ContainerMachineId, workspace, binding: crypto.randomUUID() },
			context,
		);
		let used = false;
		const connection = new Connection({
			transport: async (token, events, signal) => {
				if (used || context.abortSignal?.aborted) throw denied();
				used = true;
				const stream = AbortSignal.any([signal, context.abortSignal!]);
				try {
					const path = await hold.open(
						token,
						withAbortSignal(AbortSignal.timeout(CHECK_MS), withAbortSignal(stream, context)),
					);
					return await openLocalStream(
						path,
						token,
						{
							...events,
							end: (reason) => {
								events.end(reason);
								discard(key, entry);
							},
						},
						stream,
					);
				} catch {
					queueMicrotask(() => discard(key, entry));
					throw denied();
				}
			},
		});
		let ready: ReturnType<Connection["info"]> | undefined;
		const idle = setTimeout(() => discard(key, entry), START_MS);
		idle.unref();
		const entry = {
			life,
			hold,
			connection,
			idle,
			begin() {
				if (ready) return ready;
				ready = connection
					.info(withAbortSignal(AbortSignal.timeout(START_MS), context).abortSignal)
					.then((info) => {
						if (info.os !== "linux" || info.exe !== PI_ENV) throw denied();
						return info;
					});
				clearTimeout(idle);
				void ready.catch(() => discard(key, entry));
				return ready;
			},
		};
		entries.set(key, entry);
		const initial = new AbortController();
		const timer = setTimeout(() => initial.abort(), CHECK_MS);
		timer.unref();
		let live = false;
		const end = () => {
			clearTimeout(timer);
			discard(key, entry);
		};
		void until(
			hold.state,
			(state) => {
				if (state.kind === "live") {
					live = true;
					clearTimeout(timer);
					return false;
				}
				return live || state.kind !== "loading";
			},
			withAbortSignal(initial.signal, context),
		).then(end, end);
		return entry;
	}

	return {
		async get(machine: MachineId, workspace: WorkspaceId, context: Context) {
			context.abortSignal?.throwIfAborted();
			lifetime.abortSignal?.throwIfAborted();
			if (closed) throw denied();
			const key = JSON.stringify([machine, workspace]);
			const entry = entries.get(key) ?? bind(key, machine, workspace);
			try {
				const bound = withAbortSignal(entry.life.signal, context);
				if (!(await entry.hold.check(withAbortSignal(AbortSignal.timeout(CHECK_MS), bound)))) throw denied();
				bound.abortSignal?.throwIfAborted();
				const info = await awaitWithContext(entry.begin(), bound);
				bound.abortSignal?.throwIfAborted();
				return { connection: entry.connection, info };
			} catch {
				// Waiting is per call; cancelling one tool must not destroy another tool's authorized channel.
				context.abortSignal?.throwIfAborted();
				discard(key, entry);
				throw denied();
			}
		},
		async close() {
			closed = true;
			for (const [key, entry] of entries) discard(key, entry);
			await Promise.all(draining);
		},
	};
}

export function contributeContainerMachineEnvs(host: FacetHost<PiRoamPrincipal>) {
	contribute(host, portainerPlugin.id("container-machine-envs"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const channels = part.open(
			async (ctx) => pool(runtime.value, ctx),
			(opened) => opened.close(),
		);
		part.contribute(MachineEnvs, [
			{
				kind: ContainerMachine.name,
				env: async (machine, workspace, location, ctx) => {
					if (location.machine !== machine) throw denied();
					const { connection } = await channels.value.get(machine, workspace, ctx);
					return new RemoteExecutionEnv({ connection, id: `rcarmo.portainer:${machine}`, cwd: location.folder });
				},
				uploads: async (machine, workspace, ctx) =>
					remoteUploadsDir((await channels.value.get(machine, workspace, ctx)).info),
				fetch: async () => {
					throw new Error("Portainer container Machines do not support remote HTTP");
				},
				process: async () => {
					throw new Error("Portainer container Machines do not support external process attachment");
				},
			},
		]);
	});
}
