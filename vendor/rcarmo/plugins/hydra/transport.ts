import { addAbortListener } from "node:events";
import { Socket } from "node:net";
import type { Transport, TransportEvents } from "@earendil-works/pi-roam/v1/worker";

const CONNECT_MS = 5_000;

// The parent consumes the slot, the socket-activated service consumes the token.
// Local admission sockets for workers supply the slot themselves.
export async function stream(
	socket: string,
	prefix: string,
	token: string,
	events: TransportEvents,
	signal: AbortSignal,
): Promise<Transport> {
	signal.throwIfAborted();
	const channel = new Socket();
	const opened = Promise.withResolvers<Transport>();
	const closed = Promise.withResolvers<void>();
	const timer = setTimeout(() => channel.destroy(), CONNECT_MS);
	timer.unref();
	let connected = false;
	let ending = false;
	const close = () => {
		ending = true;
		channel.destroy();
		return closed.promise;
	};
	const abort = addAbortListener(signal, () => void close());
	const data = (chunk: Buffer) => {
		if (!ending && !signal.aborted) events.data(chunk);
	};
	const ready = () => {
		if (signal.aborted) return void close();
		clearTimeout(timer);
		connected = true;
		channel.write(`${prefix}${token}\n`);
		channel.on("data", data);
		opened.resolve({
			write: (bytes) => {
				if (!ending && !signal.aborted && !channel.destroyed) channel.write(bytes);
			},
			close,
		});
	};
	const onError = () => channel.destroy();
	channel.on("error", onError);
	channel.once("close", () => {
		clearTimeout(timer);
		abort[Symbol.dispose]();
		channel.off("connect", ready).off("data", data).off("error", onError);
		closed.resolve();
		// No Node socket error (which includes the admission path) or protocol token leaves this transport.
		if (!connected) opened.reject(new Error("Hydra parent unavailable"));
		else if (!ending) events.end("Hydra disconnected");
	});
	channel.once("connect", ready);
	try {
		channel.connect({ path: socket });
	} catch {
		channel.destroy();
	}
	return opened.promise;
}
