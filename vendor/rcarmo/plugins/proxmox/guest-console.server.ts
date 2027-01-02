import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { invalid } from "@earendil-works/pi-roam/v1";
import { outboundLifetime, untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import type { SavedConnectionDispatch } from "../../shared/saved-connection/guard.server.ts";
import { type ProxmoxAuthConfig, requestProxmoxApi } from "./client.ts";
import { type GuestMachineSelection, messages } from "./contract.ts";
import { type ConsoleTarget, openGuestConsoleTransport } from "./guest-console-transport.server.ts";
import { readRunningGuestPid, readRunningGuestRegistration } from "./qga-guest-pin.server.ts";

const MAX_SESSIONS = 8;
const MAX_PER_PERSON = 2;
const MAX_QUEUED = 256 * 1024;
const MAX_READ = 24 * 1024;
const IDLE_MS = 15_000;

export const consoleUnavailable = () =>
	invalid("args", "Proxmox: guest console unavailable", {
		message: messages.message("guestConsoleUnavailable"),
	});

type ConsoleWire = Awaited<ReturnType<typeof openGuestConsoleTransport>>;
type Scope = { readonly actor: string; readonly workspace: string; readonly cluster: string };
type Session = {
	readonly id: string;
	readonly actor: string;
	readonly scope: string;
	readonly cluster: string;
	readonly vmid: number;
	readonly life: AbortController;
	readonly chunks: Buffer[];
	wire?: ConsoleWire;
	queued: number;
	idle?: ReturnType<typeof setTimeout>;
};

/** Console bytes remain in these bounded, private queues, never in Thing state or tool results. */
export function createGuestConsoles() {
	const sessions = new Map<string, Session>();
	let stopped = false;
	const key = (scope: Scope) => JSON.stringify([scope.actor, scope.workspace, scope.cluster]);
	function close(entry: Session) {
		sessions.delete(entry.id);
		clearTimeout(entry.idle);
		entry.chunks.length = 0;
		entry.queued = 0;
		entry.life.abort();
		entry.wire?.close();
	}
	function touch(entry: Session) {
		clearTimeout(entry.idle);
		entry.idle = setTimeout(() => close(entry), IDLE_MS);
		entry.idle.unref();
	}
	function session(scope: Scope, id: string) {
		const entry = sessions.get(id);
		return entry?.scope === key(scope) && entry.wire && !entry.life.signal.aborted ? entry : undefined;
	}
	return {
		async open(
			scope: Scope,
			vmid: number,
			parent: AbortSignal | undefined,
			start: (
				signal: AbortSignal,
				output: (data: Uint8Array) => boolean,
				publish: (wire: ConsoleWire) => void,
			) => Promise<void>,
		) {
			parent?.throwIfAborted();
			if (
				stopped ||
				sessions.size >= MAX_SESSIONS ||
				[...sessions.values()].filter((row) => row.actor === scope.actor).length >= MAX_PER_PERSON
			)
				throw consoleUnavailable();
			const entry: Session = {
				id: randomUUID(),
				actor: scope.actor,
				scope: key(scope),
				cluster: scope.cluster,
				vmid,
				life: new AbortController(),
				chunks: [],
				queued: 0,
			};
			sessions.set(entry.id, entry);
			const ready = Promise.withResolvers<void>();
			const cancelled = () => close(entry);
			parent?.addEventListener("abort", cancelled, { once: true });
			const opening = outboundLifetime(entry.life.signal, {
				ms: 15_000,
				message: "Guest console opening took too long.",
			});
			try {
				const pending = start(
					entry.life.signal,
					(bytes) => {
						if (entry.life.signal.aborted || entry.queued + bytes.byteLength > MAX_QUEUED) return false;
						entry.chunks.push(Buffer.from(bytes));
						entry.queued += bytes.byteLength;
						return true;
					},
					(wire) => {
						if (entry.life.signal.aborted || entry.wire) {
							wire.close();
							return;
						}
						entry.wire = wire;
						touch(entry);
						ready.resolve();
					},
				);
				void pending.then(
					() => close(entry),
					() => close(entry),
				);
				await untilAborted(opening.signal, () => ready.promise);
				opening.check();
				return entry.id;
			} catch {
				close(entry);
				parent?.throwIfAborted();
				throw consoleUnavailable();
			} finally {
				parent?.removeEventListener("abort", cancelled);
				opening.close();
			}
		},
		read(scope: Scope, id: string) {
			const entry = session(scope, id);
			if (!entry) return { closed: true, output: "" };
			touch(entry);
			const parts: Buffer[] = [];
			let budget = MAX_READ;
			while (budget && entry.chunks.length) {
				const chunk = entry.chunks[0]!;
				const bytes = Math.min(chunk.length, budget);
				parts.push(chunk.subarray(0, bytes));
				if (bytes < chunk.length) entry.chunks[0] = chunk.subarray(bytes);
				else entry.chunks.shift();
				budget -= bytes;
				entry.queued -= bytes;
			}
			return { closed: false, output: Buffer.concat(parts, MAX_READ - budget).toString("base64") };
		},
		wire(scope: Scope, id: string) {
			const entry = session(scope, id);
			if (!entry?.wire) throw consoleUnavailable();
			touch(entry);
			return entry.wire;
		},
		close(scope: Scope, id: string) {
			const entry = sessions.get(id);
			if (entry?.scope === key(scope)) close(entry);
		},
		closeSource(cluster: string, vmid?: number) {
			for (const entry of sessions.values())
				if (entry.cluster === cluster && (vmid === undefined || entry.vmid === vmid)) close(entry);
		},
		closeAll() {
			stopped = true;
			for (const entry of sessions.values()) close(entry);
		},
	};
}

export async function inspectGuestConsole(
	auth: ProxmoxAuthConfig,
	guest: GuestMachineSelection,
	serial: "serial0" | "serial1" | "serial2" | "serial3",
	signal: AbortSignal,
) {
	const registration = await readRunningGuestRegistration(auth, guest, signal);
	const current = await requestProxmoxApi(
		auth,
		{
			method: "GET",
			path: `/nodes/${encodeURIComponent(guest.node)}/${guest.type}/${guest.vmid}/config`,
			query: { current: 1 },
			timeoutMs: 5_000,
		},
		{ signal, maxResponseBytes: 64 * 1024 },
	);
	const config = (current.body as { data?: Record<string, unknown> } | null)?.data;
	const mode = guest.type === "qemu" ? config?.[serial] : (config?.cmode ?? "tty");
	if (
		!config ||
		Array.isArray(config) ||
		config.lock !== undefined ||
		(config.template !== undefined && config.template !== 0 && config.template !== false) ||
		(guest.type === "qemu" ? mode !== "socket" : mode !== "tty" && mode !== "console" && mode !== "shell")
	)
		throw consoleUnavailable();
	// A console never uses guest exec to attest a boot. On older PVE, bound it to the running host PID.
	const hostPid = registration === null ? await readRunningGuestPid(auth, guest, signal) : null;
	return { registration, mode, hostPid };
}

/** Inspect the running guest before opening, then recheck registration, config and authority while open. */
export async function connectGuestConsole({
	auth,
	dispatch,
	approve,
	guest,
	serial,
	acceptLxcRoot,
	signal,
	output,
	publish,
}: {
	readonly auth: ProxmoxAuthConfig;
	readonly dispatch: SavedConnectionDispatch;
	readonly approve: (signal: AbortSignal) => Promise<void>;
	readonly guest: GuestMachineSelection;
	readonly serial: "serial0" | "serial1" | "serial2" | "serial3";
	readonly acceptLxcRoot: boolean;
	readonly signal: AbortSignal;
	readonly output: (data: Uint8Array) => boolean;
	readonly publish: (wire: ConsoleWire) => void;
}) {
	if (new URL(auth.baseUrl).protocol !== "https:" || auth.readOnly !== false || auth.allowDestructive !== true)
		throw consoleUnavailable();
	if (guest.type === "lxc" && !acceptLxcRoot) throw consoleUnavailable();
	const target: ConsoleTarget = guest.type === "qemu" ? { ...guest, type: "qemu", serial } : { ...guest, type: "lxc" };
	const authFor = (operation: AbortSignal): ProxmoxAuthConfig => ({
		...auth,
		dispatch: (start) => dispatch(start, () => untilAborted(operation, () => approve(operation))),
	});
	async function inspect(life: AbortSignal) {
		const operation = outboundLifetime(life, { ms: 5_000, message: "Guest console verification took too long." });
		try {
			const guarded = authFor(operation.signal);
			const pin = await inspectGuestConsole(guarded, guest, serial, operation.signal);
			operation.check();
			return pin;
		} finally {
			operation.close();
		}
	}
	const before = await inspect(signal);
	const wire = await openGuestConsoleTransport({ auth, target, dispatch, approve, signal, output });
	const life = new AbortController();
	const watch = AbortSignal.any([signal, life.signal]);
	void wire.closed.then(() => life.abort());
	try {
		const verify = async () => {
			const current = await inspect(watch);
			if (
				current.hostPid !== before.hostPid ||
				current.registration?.uid !== before.registration?.uid ||
				current.registration?.rtime !== before.registration?.rtime ||
				current.mode !== before.mode
			)
				throw consoleUnavailable();
		};
		await verify();
		await approve(watch);
		watch.throwIfAborted();
		publish(wire);
		while (!watch.aborted) {
			await delay(2_000, undefined, { signal: watch });
			await verify();
		}
	} finally {
		wire.close();
	}
}
