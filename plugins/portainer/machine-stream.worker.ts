import { addAbortListener } from "node:events";
import { Socket } from "node:net";
import type { Transport, TransportEvents } from "@earendil-works/pi-roam/v1/worker";

const MAX_QUEUED = 16 * 1024 * 1024 + 64 * 1024;

/** A one-use, same-device stream of pi-env bytes. No HTTP, Docker route, or endpoint secret reaches this facet. */
export function openLocalStream(path: string, token: string, events: TransportEvents, signal: AbortSignal) {
	signal.throwIfAborted();
	const socket = new Socket();
	const result = Promise.withResolvers<Transport>();
	const closed = Promise.withResolvers<void>();
	const timer = setTimeout(() => socket.destroy(), 10000);
	timer.unref();
	let opened = false;
	let ending = false;
	const abort = addAbortListener(signal, () => socket.destroy());
	socket.on("error", () => socket.destroy());
	socket.once("close", () => {
		clearTimeout(timer);
		abort[Symbol.dispose]();
		closed.resolve();
		if (!opened) result.reject(new Error("Portainer container worker stream unavailable on this device"));
		else if (!ending) events.end("Portainer container worker stream ended");
	});
	socket.once("connect", () => {
		if (signal.aborted) {
			socket.destroy();
			return;
		}
		clearTimeout(timer);
		opened = true;
		socket.write(token, "ascii");
		socket.on("data", (chunk: Buffer) => {
			if (!ending && !signal.aborted) events.data(chunk);
		});
		result.resolve({
			write(data) {
				if (ending || signal.aborted || socket.destroyed) return;
				if (socket.writableLength + data.byteLength > MAX_QUEUED) socket.destroy();
				else socket.write(data);
			},
			close() {
				ending = true;
				socket.destroy();
				return closed.promise;
			},
		});
	});
	try {
		socket.connect(path);
	} catch {
		socket.destroy();
	}
	return result.promise;
}
