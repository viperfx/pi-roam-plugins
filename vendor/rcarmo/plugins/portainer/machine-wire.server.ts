import { addAbortListener } from "node:events";
import { request } from "node:https";
import { type Duplex, Transform, type TransformCallback } from "node:stream";
import type { TLSSocket } from "node:tls";
import type { Transport, TransportEvents } from "@earendil-works/pi-roam/v1/server";
import type { PortainerAuthConfig } from "./client.ts";
import { normalizePortainerBaseUrl } from "./contract.ts";
import { fullId, MachineConnectionError, refused } from "./machine-policy.ts";

const MEDIA = "application/vnd.docker.multiplexed-stream";
const MAX_FRAME = 16 * 1024 * 1024;
export const MAX_QUEUED = MAX_FRAME + 64 * 1024;
const START = '{"Detach":false,"Tty":false}';

// Docker sends eight-byte headers and stream 1 (stdout) / 2 (stderr) payloads.
// Never feed stderr (or a Docker system error) into pi-env or surface upstream bytes in an error.
export class DockerStdout extends Transform {
	#header = Buffer.alloc(8);
	#used = 0;
	#remaining = 0;
	#stdout = false;

	_transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
		let at = 0;
		while (at < chunk.length) {
			if (this.#remaining === 0) {
				const end = Math.min(chunk.length, at + 8 - this.#used);
				this.#used += chunk.copy(this.#header, this.#used, at, end);
				at = end;
				if (this.#used < 8) break;
				this.#used = 0;
				const kind = this.#header[0];
				this.#remaining = this.#header.readUInt32BE(4);
				if ((kind !== 1 && kind !== 2) || this.#header.readUIntBE(1, 3) !== 0 || this.#remaining > MAX_FRAME) {
					done(refused("invalid Docker stream frame"));
					return;
				}
				this.#stdout = kind === 1;
			}
			const count = Math.min(this.#remaining, chunk.length - at);
			if (count && this.#stdout) this.push(chunk.subarray(at, at + count));
			at += count;
			this.#remaining -= count;
		}
		done();
	}

	_flush(done: TransformCallback) {
		done(this.#used || this.#remaining ? refused("truncated Docker stream") : undefined);
	}
}

export function verifiedBase(auth: PortainerAuthConfig) {
	let base: URL;
	try {
		base = new URL(normalizePortainerBaseUrl(auth.baseUrl));
	} catch (error) {
		throw new MachineConnectionError(error);
	}
	if (
		base.protocol !== "https:" ||
		auth.allowInsecureTls !== false ||
		auth.readOnly !== false ||
		auth.allowDestructive !== true ||
		!auth.apiKey.trim()
	)
		throw new MachineConnectionError();
	return base.href;
}

export function dockerRoute(environment: number) {
	if (!Number.isInteger(environment) || environment < 1 || environment > 2147483647)
		throw refused("invalid Docker environment");
	return `/endpoints/${environment}/docker`;
}

export class DockerUpgradeGatewayError extends Error {
	constructor() {
		super(
			"Portainer returned HTTP 502 for Docker exec upgrade. The dedicated verified-TLS Docker endpoint must support HTTP/1.1 upgrade through Portainer.",
		);
	}
}

// Upgrades never follow redirects, never accept proxy-provided routes, and use the exact saved HTTPS origin and prefix.
export function upgradeDocker(auth: PortainerAuthConfig, environment: number, exec: unknown, signal: AbortSignal) {
	const url = `${verifiedBase(auth)}${dockerRoute(environment)}/exec/${fullId(exec)}/start`;
	return new Promise<Duplex>((resolve, reject) => {
		signal.throwIfAborted();
		const failed = () => reject(refused("verified Docker exec upgrade failed"));
		const req = request(url, {
			method: "POST",
			agent: false,
			rejectUnauthorized: true,
			headers: {
				"X-API-Key": auth.apiKey.trim(),
				"Content-Type": "application/json",
				"Content-Length": START.length,
				Accept: MEDIA,
				Connection: "Upgrade",
				Upgrade: "tcp",
			},
		});
		const abort = addAbortListener(signal, () => {
			req.destroy();
			failed();
		});
		req.once("close", () => abort[Symbol.dispose]());
		req.once("error", failed);
		req.once("response", (response) => {
			response.on("error", failed);
			if (response.statusCode === 502) reject(new DockerUpgradeGatewayError());
			else failed();
			response.destroy();
		});
		req.once("upgrade", (response, socket: TLSSocket, head) => {
			// An error between returning the paused socket and installing its consumers is still contained.
			socket.on("error", failed);
			if (
				signal.aborted ||
				response.statusCode !== 101 ||
				!socket.authorized ||
				response.headers.upgrade !== "tcp" ||
				response.headers["content-type"] !== MEDIA
			) {
				socket.destroy();
				failed();
				return;
			}
			// Transfer only after checking admission. The finite saved-source operation ends at the
			// response; the caller adopts the paused socket under a distinct revocable stream lifetime.
			abort[Symbol.dispose]();
			socket.pause();
			if (head.length) socket.unshift(head);
			resolve(socket);
		});
		req.end(START);
	});
}

export function dockerChannel(socket: Duplex, signal: AbortSignal) {
	const stdout = new DockerStdout();
	const socketGone = Promise.withResolvers<void>();
	const outputGone = Promise.withResolvers<void>();
	const gone = Promise.all([socketGone.promise, outputGone.promise]).then(() => undefined);
	const stop = () => {
		socket.destroy();
		stdout.destroy();
	};
	const aborted = addAbortListener(signal, stop);
	let graceful: ReturnType<typeof setTimeout> | undefined;
	const drain = () => {
		graceful ??= setTimeout(stop, 750);
		graceful.unref();
	};
	const close = () => {
		if (!socket.destroyed) socket.end();
		drain();
		return gone;
	};
	socket.on("error", stop);
	stdout.on("error", stop);
	socket.once("end", () => {
		socket.end();
		drain();
	});
	socket.once("close", () => {
		if (!socket.readableEnded) stdout.destroy();
		else drain(); // Preserve already received stdout, including a final mux frame, until it drains.
		socketGone.resolve();
	});
	stdout.once("close", () => outputGone.resolve());
	void gone.then(() => {
		aborted[Symbol.dispose]();
		clearTimeout(graceful);
	});
	if (socket.destroyed) {
		socketGone.resolve();
		stop();
	}
	if (signal.aborted) stop();
	return { socket, stdout, closed: gone, close, stop, read: () => socket.pipe(stdout) };
}

export function asTransport(channel: ReturnType<typeof dockerChannel>, events: TransportEvents): Transport {
	const { stdout, socket } = channel;
	let ended = false;
	stdout.on("data", (data: Buffer) => {
		if (!ended) events.data(data);
	});
	void channel.closed.then(() => {
		if (ended) return;
		ended = true;
		events.end("Portainer container stream ended");
	});
	// Connection installs its session after the transport's promise resolves.
	setImmediate(() => {
		if (!ended) channel.read();
	});
	return {
		write(data) {
			if (ended || socket.destroyed) return;
			if (data.byteLength + socket.writableLength > MAX_QUEUED) channel.stop();
			else socket.write(data);
		},
		close() {
			ended = true;
			return channel.close();
		},
	};
}
