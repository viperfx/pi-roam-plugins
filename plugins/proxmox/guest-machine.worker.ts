import {
	BACKGROUND_CONTEXT,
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
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { GuestMachine, type GuestMachineId, GuestMachineWork } from "./guest-machine-contract.ts";
import { proxmoxPlugin } from "./plugin.ts";
import { qgaExecutionEnv } from "./qga-env.ts";

const unavailable = () => new Error("This operation is not available on the Proxmox guest Machine.");
const MAX_SCOPES = 16;
const IDLE_MS = 180_000;
type Entry = {
	readonly hold: Reference<typeof GuestMachineWork>;
	readonly life: AbortController;
	timer?: ReturnType<typeof setTimeout>;
};

export function contributeGuestMachineEnvs(host: FacetHost<PiRoamPrincipal>) {
	contribute(host, proxmoxPlugin.id("guest-machine-envs"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const opened = part.open(
			async () => new Map<string, Entry>(),
			(entries) => {
				for (const [key, entry] of entries) discard(entries, key, entry);
			},
		);
		function discard(entries: Map<string, Entry>, key: string, entry: Entry) {
			if (entries.get(key) !== entry) return;
			entries.delete(key);
			clearTimeout(entry.timer);
			entry.life.abort();
			entry.hold.release();
		}
		function reference(machine: MachineId, workspace: WorkspaceId, context: Context) {
			context.abortSignal?.throwIfAborted();
			const entries = opened.value;
			const key = JSON.stringify([machine, workspace]);
			let entry = entries.get(key);
			if (!entry) {
				if (entries.size >= MAX_SCOPES) throw unavailable();
				const life = new AbortController();
				const hold = runtime.value.host.hold(
					GuestMachineWork,
					{ workspace, machine: machine as GuestMachineId, binding: crypto.randomUUID() },
					withAbortSignal(life.signal, BACKGROUND_CONTEXT),
				);
				entry = { hold, life };
				entries.set(key, entry);
				const bound = entry;
				let live = false;
				const end = () => discard(entries, key, bound);
				void until(
					hold.state,
					(state) => {
						if (state.kind === "live") {
							live = true;
							return false;
						}
						return live || state.kind !== "loading";
					},
					withAbortSignal(life.signal, BACKGROUND_CONTEXT),
				).then(end, end);
			}
			const active = entry;
			clearTimeout(active.timer);
			active.timer = setTimeout(() => discard(entries, key, active), IDLE_MS);
			active.timer.unref();
			return active;
		}
		part.contribute(MachineEnvs, [
			{
				kind: GuestMachine.name,
				async env(machine, workspace, location, context) {
					if (location.machine !== machine) throw unavailable();
					const ref = () => reference(machine, workspace, context);
					const admission = ref();
					const info = await admission.hold.info(withAbortSignal(AbortSignal.timeout(20_000), context));
					const life = new AbortController();
					const operations = AbortSignal.any([life.signal, admission.life.signal]);
					const leases = new Set<{ entry: Entry; id: string }>();
					const close = async (lease: { entry: Entry; id: string }) => {
						if (!leases.delete(lease)) return;
						await lease.entry.hold.close(
							{ lease: lease.id },
							withAbortSignal(AbortSignal.timeout(10_000), BACKGROUND_CONTEXT),
						);
					};
					return qgaExecutionEnv(`rcarmo.proxmox:${machine}`, location.folder || info.home, {
						run: async (script, seconds, ctx, timeoutMs) => {
							operations.throwIfAborted();
							admission.timer?.refresh();
							const answer = await admission.hold.run(
								{ script, seconds, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
								withAbortSignal(operations, ctx),
							);
							return {
								exitCode: answer.exitCode,
								stdout: Buffer.from(answer.stdout, "base64"),
								stderr: Buffer.from(answer.stderr, "base64"),
							};
						},
						hold: async (script, seconds, ctx) => {
							operations.throwIfAborted();
							admission.timer?.refresh();
							const id = await admission.hold.hold({ script, seconds }, withAbortSignal(operations, ctx));
							const lease = { entry: admission, id };
							leases.add(lease);
							return { close: () => close(lease) };
						},
						close: async () => {
							life.abort();
							await Promise.all([...leases].map(close));
						},
					});
				},
				async uploads(machine, workspace, context) {
					return (
						await reference(machine, workspace, context).hold.info(
							withAbortSignal(AbortSignal.timeout(20_000), context),
						)
					).uploads;
				},
				fetch: async () => {
					throw unavailable();
				},
				process: async () => {
					throw unavailable();
				},
			},
		]);
	});
}
