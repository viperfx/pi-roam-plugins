import { timingSafeEqual } from "node:crypto";
import { addAbortListener } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refused } from "./machine-policy.ts";
import type { dockerChannel } from "./machine-wire.server.ts";

// Linux same-device worker only. The directory is mode 0700; proof is a fresh, fixed-length capability
// that never appears in the path. Consume the listener before starting the only permitted remote exec.
export async function brokerGrant(
	token: string,
	signal: AbortSignal,
	start: (signal: AbortSignal) => Promise<ReturnType<typeof dockerChannel>>,
) {
	signal.throwIfAborted();
	if (!/^[0-9a-f]{32}$/.test(token)) throw refused("invalid daemon handshake");
	const proof = Buffer.from(token, "ascii");
	const root = await mkdtemp(join(tmpdir(), "pi-pm-"));
	const path = join(root, "s");
	const opened = Promise.withResolvers<string>();
	const closed = Promise.withResolvers<void>();
	const stop = new AbortController();
	let input: Socket | undefined;
	let inputGone: Promise<void> | undefined;
	let remote: Awaited<ReturnType<typeof start>> | undefined;
	let starting: Promise<void> | undefined;
	let unbound: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	const srv = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
		socket.on("error", () => socket.destroy());
		if (input || stop.signal.aborted || signal.aborted) {
			socket.destroy();
			return;
		}
		input = socket;
		inputGone = new Promise((resolve) =>
			socket.once("close", () => {
				resolve();
				void close();
			}),
		);
		// `read(n)` leaves any coalesced pi-env bytes buffered with Node backpressure until the proxy is ready.
		const authenticate = () => {
			const bytes: Buffer | null = socket.read(proof.length);
			if (bytes === null) return;
			socket.off("readable", authenticate);
			if (!timingSafeEqual(bytes, proof) || signal.aborted || stop.signal.aborted) {
				void close();
				return;
			}
			clearTimeout(expiry);
			void unbind();
			starting = start(stop.signal).then(
				(channel) => {
					remote = channel;
					if (socket.destroyed || stop.signal.aborted) {
						channel.stop();
						return;
					}
					void channel.closed.then(() => {
						void close();
					});
					channel.stdout.pipe(socket);
					socket.pipe(channel.socket);
					channel.read();
				},
				() => {
					queueMicrotask(() => {
						void close();
					});
				},
			);
		};
		socket.on("readable", authenticate);
	});
	function unbind() {
		unbound ??= new Promise((resolve) => srv.close(() => resolve()));
		return unbound;
	}
	function close() {
		if (closing) return closing;
		closing = Promise.resolve().then(async () => {
			aborted[Symbol.dispose]();
			clearTimeout(expiry);
			stop.abort();
			input?.destroy();
			remote?.stop();
			await Promise.all([unbind(), inputGone, starting]);
			await remote?.closed;
			await rm(root, { recursive: true, force: true }).catch(() => undefined);
			opened.reject(refused("local worker grant closed"));
			closed.resolve();
		});
		return closing;
	}
	const aborted = addAbortListener(signal, () => {
		void close();
	});
	const expiry = setTimeout(() => {
		void close();
	}, 5000);
	expiry.unref();
	srv.on("error", () => {
		void close();
	});
	try {
		if (signal.aborted) void close();
		else
			srv.listen({ path, backlog: 1 }, () => {
				if (signal.aborted || closing) void close();
				else opened.resolve(path);
			});
	} catch {
		void close();
	}
	return { path: await opened.promise, closed: closed.promise, close };
}
