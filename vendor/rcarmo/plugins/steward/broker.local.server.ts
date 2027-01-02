// Chord carries only the socket path and one-shot challenge. Requests and raw
// provider events travel on the authenticated server-local socket.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ctx, type PiRoamPrincipal, type Reference, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { StewardBroker } from "./broker.contract.ts";
import { LocalFrames, MAX_LOCAL_REQUEST_BYTES } from "./broker.local-wire.ts";

type Input = { provider: string; model: string; kind: string; context: unknown; stream?: boolean };
export async function localBrokerProof(
	broker: Reference<typeof StewardBroker>,
	input: Input,
	ctx: Ctx<PiRoamPrincipal>,
	options: { challengeOverride?: string; pathOverride?: string; timeoutMs?: number } = {},
): Promise<unknown> {
	if (process.platform === "win32") throw new Error("local broker unavailable");
	const dir = await mkdtemp(join(tmpdir(), "steward-local-"));
	await chmod(dir, 0o700);
	const path = join(dir, "s");
	if (Buffer.byteLength(path) > 100) {
		await rm(dir, { recursive: true, force: true });
		throw new Error("local broker unavailable");
	}
	const server = createServer();
	let socket: Socket | undefined;
	const signal = AbortSignal.any([
		...(ctx.abortSignal ? [ctx.abortSignal] : []),
		AbortSignal.timeout(options.timeoutMs ?? 10000),
	]);
	const callCtx = withAbortSignal(signal, ctx);
	let call: Promise<unknown> | undefined;
	try {
		server.listen(path);
		await once(server, "listening", { signal });
		await chmod(path, 0o600);
		const challenge = randomBytes(32).toString("hex");
		const accepted = once(server, "connection", { signal });
		call = broker.localProof(
			{ path: options.pathOverride ?? path, challenge: options.challengeOverride ?? challenge },
			callCtx,
		);
		// Observe failure even when no connection reaches the listener.
		const failed = call.then(
			() => new Promise<never>(() => {}),
			() => {
				throw new Error("local broker unavailable");
			},
		);
		const [connected] = await Promise.race([accepted, failed]);
		socket = connected as Socket;
		const frames = new LocalFrames(socket);
		const hello = await frames.next(signal);
		const value = hello && typeof hello === "object" && "challenge" in hello ? hello.challenge : undefined;
		if (typeof value !== "string") throw new Error("local broker authentication failed");
		const got = Buffer.from(value);
		const wanted = Buffer.from(challenge);
		if (got.length !== wanted.length || !timingSafeEqual(got, wanted))
			throw new Error("local broker authentication failed");
		frames.write({ ...input, stream: true }, MAX_LOCAL_REQUEST_BYTES);
		const events: unknown[] = [];
		let size = 0;
		let taskInput: unknown;
		for (;;) {
			const frame = await frames.next(signal);
			if (!frame || typeof frame !== "object") throw new Error("invalid local stream");
			if ("done" in frame && frame.done === true) {
				taskInput = "taskInput" in frame ? frame.taskInput : undefined;
				break;
			}
			if ("secrets" in frame && Array.isArray(frame.secrets)) continue;
			if ("endpoint" in frame && typeof frame.endpoint === "string") continue;
			if (!("event" in frame)) throw new Error("invalid local stream");
			size += Buffer.byteLength(JSON.stringify(frame.event), "utf8");
			if (size > 1_000_000 || events.length >= 512) throw new Error("local stream too large");
			events.push(frame.event);
		}
		const result = input.stream ? events : { response: events, taskInput };
		const finished = await call;
		if (!finished || typeof finished !== "object" || !("ok" in finished) || !finished.ok)
			throw new Error("local broker unavailable");
		return result;
	} finally {
		socket?.destroy();
		server.close();
		void call?.catch(() => {});
		await rm(dir, { recursive: true, force: true });
	}
}

/** Authenticate a local worker before giving it the request, then stream to the server. */
export async function openLocalBrokerStream(
	broker: Reference<typeof StewardBroker>,
	input: {
		provider: string;
		model: string;
		context: unknown;
		options?: Record<string, unknown>;
		allowFetch?: boolean;
		kind: string;
	},
	ctx: Ctx<PiRoamPrincipal>,
	verify: () => Promise<void>,
	grantSignal?: AbortSignal,
	onSecrets?: (values: readonly string[]) => void,
	onEndpoint?: (value: string) => void,
	prepare?: () => Promise<void>,
): Promise<{ events: AsyncIterable<unknown>; close: () => Promise<void> }> {
	if (process.platform === "win32") throw new Error("local broker unavailable");
	const controller = new AbortController();
	const signal = AbortSignal.any([
		controller.signal,
		...(ctx.abortSignal ? [ctx.abortSignal] : []),
		...(grantSignal ? [grantSignal] : []),
		AbortSignal.timeout(30 * 60_000),
	]);
	const dir = await mkdtemp(join(tmpdir(), "steward-local-"));
	await chmod(dir, 0o700);
	const path = join(dir, "s");
	const server = createServer();
	let socket: Socket | undefined;
	let call: Promise<unknown> | undefined;
	let closing: Promise<void> | undefined;
	const connections = new Set<Socket>();
	server.on("connection", (connection) => {
		connections.add(connection);
		connection.once("close", () => connections.delete(connection));
	});
	const onAbort = () => {
		void close().catch(() => {});
	};
	const close = () => {
		closing ??= (async () => {
			signal.removeEventListener("abort", onAbort);
			controller.abort();
			for (const connection of connections) connection.destroy();
			socket?.destroy();
			const endServer = server.listening
				? new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
				: Promise.resolve();
			const endCall = call
				? call.then(
						() => {},
						() => {},
					)
				: Promise.resolve();
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.all([endServer, endCall]),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("local broker close timed out")), 5000);
						timer.unref?.();
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
				await rm(dir, { recursive: true, force: true });
			}
		})();
		return closing;
	};
	if (signal.aborted) {
		await close();
		throw new Error("local broker unavailable");
	}
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		if (Buffer.byteLength(path) > 100) throw new Error("local broker unavailable");
		server.listen(path);
		await once(server, "listening", { signal });
		await chmod(path, 0o600);
		const challenge = randomBytes(32).toString("hex");
		const accepted = once(server, "connection", { signal });
		call = broker.localProof({ path, challenge }, withAbortSignal(signal, ctx));
		const failed = call.then(
			() => new Promise<never>(() => {}),
			() => {
				throw new Error("local broker unavailable");
			},
		);
		const [connected] = await Promise.race([accepted, failed]);
		socket = connected as Socket;
		const frames = new LocalFrames(socket);
		const hello = await frames.next(signal);
		const token = hello && typeof hello === "object" && "challenge" in hello ? hello.challenge : undefined;
		if (typeof token !== "string") throw new Error("local broker authentication failed");
		const got = Buffer.from(token);
		const expected = Buffer.from(challenge);
		if (got.length !== expected.length || !timingSafeEqual(got, expected))
			throw new Error("local broker authentication failed");
		await verify();
		await prepare?.();
		await verify();
		frames.write({ ...input, stream: true }, MAX_LOCAL_REQUEST_BYTES);
		const events = (async function* () {
			let describedAuth = false;
			try {
				for (;;) {
					const frame = await frames.next(signal);
					if (!frame || typeof frame !== "object") throw new Error("invalid local stream");
					if ("done" in frame && frame.done === true) break;
					if ("secrets" in frame) {
						if (
							!Array.isArray(frame.secrets) ||
							frame.secrets.some((value) => typeof value !== "string") ||
							frame.secrets.length > 256
						)
							throw new Error("invalid local secrets");
						onSecrets?.(frame.secrets as string[]);
						describedAuth = true;
						continue;
					}
					if ("endpoint" in frame) {
						if (typeof frame.endpoint !== "string" || frame.endpoint.length > 16_384)
							throw new Error("invalid local endpoint");
						onEndpoint?.(frame.endpoint);
						continue;
					}
					if (!("event" in frame) || !describedAuth) throw new Error("invalid local stream");
					await verify();
					yield frame.event;
				}
				await call;
			} finally {
				await close();
			}
		})();
		return { events, close };
	} catch (error) {
		await close();
		throw error;
	}
}
