import { WebSocket } from "@earendil-works/pi-roam/v1/server";
import { outboundLifetime, untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import type { SavedConnectionDispatch } from "../../shared/saved-connection/guard.server.ts";
import { type ProxmoxAuthConfig, type ProxmoxHttpTransport, requestProxmoxApi } from "./client.ts";

const OPEN_MS = 15_000;
const LIFETIME_MS = 30 * 60_000;
const KEEPALIVE_MS = 30_000;
const MAX_FRAME = 64 * 1024;
const MAX_BUFFERED = 256 * 1024;
const MAX_INPUT = 16 * 1024;

type Serial = "serial0" | "serial1" | "serial2" | "serial3";
export type ConsoleTarget = { readonly node: string; readonly vmid: number } & (
	| { readonly type: "qemu"; readonly serial: Serial }
	| { readonly type: "lxc" }
);

type SocketBytes = Buffer | Buffer[] | ArrayBuffer;
interface ConsoleSocket {
	readonly readyState: number;
	readonly bufferedAmount: number;
	on(event: "error" | "close" | "open", callback: () => void): unknown;
	on(event: "message", callback: (data: SocketBytes) => void): unknown;
	send(payload: Buffer | string, callback: (error?: Error) => void): void;
	terminate(): void;
}
const dialGuest = (url: URL, authorization: string, rejectUnauthorized: boolean): ConsoleSocket =>
	new WebSocket(url, "binary", {
		headers: { Authorization: authorization },
		handshakeTimeout: OPEN_MS,
		followRedirects: false,
		rejectUnauthorized,
		perMessageDeflate: false,
		maxPayload: MAX_FRAME,
	});

const unavailable = () => new Error("The Proxmox guest console is unavailable.");

/** Caller supplies the saved-source queue and a live, person-only authorization check. */
export async function openGuestConsoleTransport({
	auth,
	target,
	dispatch,
	approve,
	signal,
	output,
	transport,
	dial = dialGuest,
}: {
	readonly auth: ProxmoxAuthConfig;
	readonly target: ConsoleTarget;
	readonly dispatch: SavedConnectionDispatch;
	readonly approve: (signal: AbortSignal) => Promise<void>;
	readonly signal: AbortSignal;
	/** Return false if the receiver's bounded queue is full. */
	readonly output: (bytes: Uint8Array) => boolean;
	readonly transport?: ProxmoxHttpTransport;
	readonly dial?: typeof dialGuest;
}) {
	if (new URL(auth.baseUrl).protocol !== "https:") throw new Error("The Proxmox guest console requires HTTPS.");
	if (auth.readOnly !== false || auth.allowDestructive !== true)
		throw new Error("The Proxmox guest console requires cluster mutations and destructive workflows to be enabled.");
	if (
		!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(target.node) ||
		!Number.isSafeInteger(target.vmid) ||
		target.vmid < 100 ||
		target.vmid > 999_999_999 ||
		(target.type === "qemu" && !/^serial[0-3]$/.test(target.serial))
	)
		throw unavailable();
	const path = `/nodes/${encodeURIComponent(target.node)}/${target.type}/${target.vmid}`;
	const startup = outboundLifetime(signal, {
		ms: OPEN_MS,
		message: "The Proxmox guest console did not open in time.",
	});
	const lifetime = outboundLifetime(signal, { ms: LIFETIME_MS, message: "The Proxmox guest console expired." });
	const closed = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<void>();
	// Close may be called before the request reaches the upgrade.
	void ready.promise.catch(() => {});
	let ws: ConsoleSocket | undefined;
	let keepalive: ReturnType<typeof setInterval> | undefined;
	let ended = false;
	const close = () => {
		if (ended) return;
		ended = true;
		clearInterval(keepalive);
		lifetime.signal.removeEventListener("abort", close);
		lifetime.close();
		ready.reject(unavailable());
		ws?.terminate();
		closed.resolve();
	};
	lifetime.signal.addEventListener("abort", close, { once: true });

	const approved = () => untilAborted(startup.signal, () => approve(startup.signal));
	const send = (payload: string | Buffer) => {
		if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + Buffer.byteLength(payload) > MAX_BUFFERED) {
			close();
			throw unavailable();
		}
		try {
			ws.send(payload, (error) => {
				if (error) close();
			});
		} catch {
			close();
			throw unavailable();
		}
	};

	try {
		const response = await requestProxmoxApi(
			{ ...auth, dispatch: (start) => dispatch(start, approved) },
			{
				method: "POST",
				path: `${path}/termproxy`,
				body: target.type === "qemu" ? { serial: target.serial } : undefined,
				timeoutMs: OPEN_MS,
			},
			{ signal: startup.signal, transport, check: startup.check, maxResponseBytes: 16 * 1024 },
		);
		const { user, ticket, port } = (response.body as { data?: Record<string, unknown> } | null)?.data ?? {};
		if (
			typeof user !== "string" ||
			!/^[a-zA-Z0-9@!_.-]{1,256}$/.test(user) ||
			typeof ticket !== "string" ||
			!/^[!-~]{1,512}$/.test(ticket) ||
			ticket.includes("[REDACTED]") ||
			typeof port !== "number" ||
			!Number.isInteger(port) ||
			port < 5900 ||
			port > 5999
		)
			throw unavailable();
		await untilAborted(startup.signal, () =>
			dispatch(() => {
				startup.check();
				const url = new URL(auth.baseUrl);
				url.protocol = "wss:";
				url.pathname = `${url.pathname}${path}/vncwebsocket`;
				url.search = new URLSearchParams({ port: String(port), vncticket: ticket }).toString();
				ws = dial(url, `PVEAPIToken=${auth.tokenId.trim()}=${auth.secret.trim()}`, auth.allowInsecureTls !== true);
				ws.on("error", close);
				ws.on("close", close);
				ws.on("open", () => {
					try {
						startup.check();
						send(`${user}:${ticket}\n`);
					} catch {
						close();
					}
				});
				let ack = 0;
				ws.on("message", (data) => {
					if (ended) return;
					const bytes = Buffer.isBuffer(data)
						? data
						: Array.isArray(data)
							? Buffer.concat(data)
							: Buffer.from(data);
					let offset = 0;
					while (ack < 2 && offset < bytes.length) {
						if (bytes[offset++] !== (ack === 0 ? 79 : 75)) {
							close();
							return;
						}
						if (++ack === 2) ready.resolve();
					}
					if (offset < bytes.length) {
						try {
							if (!output(bytes.subarray(offset))) close();
						} catch {
							close();
						}
					}
				});
				return ready.promise;
			}, approved),
		);
		startup.check();
		lifetime.check();
		if (ended) throw unavailable();
	} catch {
		close();
		signal.throwIfAborted();
		throw unavailable();
	} finally {
		startup.close();
	}

	async function write(payload: Buffer | string) {
		const operation = outboundLifetime(lifetime.signal, { ms: 5_000, message: "Console approval timed out." });
		try {
			await untilAborted(operation.signal, () =>
				dispatch(
					async () => {
						operation.check();
						send(payload);
					},
					() => untilAborted(operation.signal, () => approve(operation.signal)),
				),
			);
		} catch {
			close();
			throw unavailable();
		} finally {
			operation.close();
		}
	}
	keepalive = setInterval(() => {
		void write("2").catch(close);
	}, KEEPALIVE_MS);
	keepalive.unref();
	return {
		closed: closed.promise,
		close,
		async input(bytes: Uint8Array) {
			if (bytes.byteLength === 0 || bytes.byteLength > MAX_INPUT) throw unavailable();
			await write(Buffer.concat([Buffer.from(`0:${bytes.byteLength}:`), bytes]));
		},
		async resize(cols: number, rows: number) {
			if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 300)
				throw unavailable();
			await write(`1:${cols}:${rows}:`);
		},
	};
}
