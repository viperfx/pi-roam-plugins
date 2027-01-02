// Bounded newline-framed JSON for the local broker. Input and output have
// different limits: the input may hold a full public transcript, never events.
import type { Socket } from "node:net";
export const MAX_LOCAL_EVENT_BYTES = 1_000_000;
export const MAX_LOCAL_REQUEST_BYTES = 32 * 1024 * 1024 + 256 * 1024;
export class LocalFrames {
	private parts: Buffer[] = [];
	private partBytes = 0;
	private readonly frames: { value: unknown; size: number }[] = [];
	private queuedBytes = 0;
	private waiter?: { resolve: (value: unknown) => void; reject: (error: Error) => void };
	private failure?: Error;
	private readonly socket: Socket;
	private readonly maxRead: number;
	constructor(socket: Socket, maxRead = MAX_LOCAL_EVENT_BYTES) {
		this.socket = socket;
		this.maxRead = maxRead;
		socket.on("data", (chunk: Buffer) => {
			let from = 0;
			while (from < chunk.length) {
				const newline = chunk.indexOf(10, from);
				const end = newline < 0 ? chunk.length : newline;
				const piece = chunk.subarray(from, end);
				this.partBytes += piece.length;
				if (this.partBytes > this.maxRead) {
					this.fail(new Error("local frame too large"));
					return;
				}
				this.parts.push(piece);
				if (newline < 0) break;
				try {
					const size = this.partBytes;
					const text = Buffer.concat(this.parts, size).toString("utf8");
					this.parts = [];
					this.partBytes = 0;
					const frame = JSON.parse(text) as unknown;
					if (this.waiter) {
						const w = this.waiter;
						this.waiter = undefined;
						w.resolve(frame);
					} else {
						this.frames.push({ value: frame, size });
						this.queuedBytes += size;
						if (this.frames.length > 512 || this.queuedBytes > this.maxRead) {
							this.fail(new Error("too many local frames"));
							return;
						}
					}
				} catch {
					this.fail(new Error("invalid local frame"));
					return;
				}
				from = newline + 1;
			}
		});
		socket.on("error", () => this.fail(new Error("local socket failed")));
		socket.on("end", () => this.fail(new Error("local socket ended")));
		socket.on("close", () => this.fail(new Error("local socket closed")));
	}
	private fail(error: Error) {
		if (this.failure) return;
		this.failure = error;
		if (this.waiter) {
			const w = this.waiter;
			this.waiter = undefined;
			w.reject(error);
		}
		this.socket.destroy();
	}
	next(signal?: AbortSignal): Promise<unknown> {
		if (this.frames.length) {
			const frame = this.frames.shift()!;
			this.queuedBytes -= frame.size;
			return Promise.resolve(frame.value);
		}
		if (this.failure) return Promise.reject(this.failure);
		if (this.waiter) return Promise.reject(new Error("concurrent frame wait"));
		if (signal?.aborted) return Promise.reject(new Error("aborted"));
		return new Promise((resolve, reject) => {
			const abort = () => {
				this.waiter = undefined;
				reject(new Error("aborted"));
			};
			this.waiter = {
				resolve: (value) => {
					signal?.removeEventListener("abort", abort);
					resolve(value);
				},
				reject: (error) => {
					signal?.removeEventListener("abort", abort);
					reject(error);
				},
			};
			signal?.addEventListener("abort", abort, { once: true });
		});
	}
	write(value: unknown, max = MAX_LOCAL_EVENT_BYTES): boolean {
		const frame = JSON.stringify(value);
		if (Buffer.byteLength(frame, "utf8") > max) throw new Error("local frame too large");
		return this.socket.write(`${frame}\n`);
	}
}
