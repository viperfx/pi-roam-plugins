import { homedir } from "node:os";
import { join } from "node:path";
import { constant, contribute, defineFacet, deny, invalid } from "@earendil-works/pi-roam/v1";
import { admitOwner, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { serveAgents } from "./agents.server.ts";
import { SyncService } from "./contract.ts";
import { Daemon } from "./daemon.ts";
import { AgentStore } from "./grants.ts";
import { ReminderState, Reminders, raiser, watch } from "./inbox.server.ts";
import { Manager } from "./manager.ts";
import { syncthingPlugin } from "./plugin.ts";

async function call<T>(fn: () => Promise<T>) {
	try {
		return await fn();
	} catch (err) {
		throw invalid(
			"args",
			err instanceof Error && !("code" in err)
				? err.message
				: "Check daemon and sync directory permissions, then retry.",
		);
	}
}
export default defineFacet((host, self) => {
	const daemon = new Daemon();
	let runtime: { readonly value: ServerRuntime } | undefined;
	let lifetime: AbortSignal | undefined;
	let manager: Manager | undefined;
	let store: AgentStore | undefined;
	const live = () => {
		const value = runtime?.value;
		if (!value) throw new Error("Syncthing is starting. Retry shortly.");
		return value;
	};
	// One manager and one store per server: they serialise every writer.
	const getManager = () => {
		manager ??= new Manager(
			daemon.request,
			process.env.PI_SYNCTHING_ROOT || join(homedir(), "PiSync"),
			live().dataDir,
		);
		return manager;
	};
	const getStore = () => {
		store ??= new AgentStore(live().dataDir);
		return store;
	};
	contribute(host, syncthingPlugin.id("daemon"), (part) => {
		const registry = part.registry(ServerRuntime);
		runtime = registry;
		part.onLive(async (ctx) => {
			const signal = ctx.abortSignal;
			if (!signal) return;
			lifetime = signal;
			const reminders = new Reminders(
				raiser(() => registry.value, signal),
				new ReminderState(registry.value.dataDir),
			);
			await Promise.all([daemon.run(registry.value.dataDir, signal), watch(daemon, getManager, reminders, signal)]);
		});
	});
	serveAgents(host, self, {
		daemon,
		manager: getManager,
		store: getStore,
		runtime: live,
		lifetime: () => lifetime,
	});
	host.serve(
		SyncService,
		(_params, _principal, _admitted, serviceSelf) => {
			runtime ??= serviceSelf.registry(ServerRuntime);
			return {
				status: () => call(() => getManager().status()),
				browse: ({ path }) => call(() => getManager().browse(path)),
				apply: async ({ revision, change }) => {
					await call(() => getManager().apply(revision, change));
					return { saved: true as const };
				},
			};
		},
		{
			admit: (params, principal, admitSelf) =>
				principal?.kind === "person"
					? admitOwner(params, principal, admitSelf)
					: constant(deny("Pi owner required")),
		},
	);
});
