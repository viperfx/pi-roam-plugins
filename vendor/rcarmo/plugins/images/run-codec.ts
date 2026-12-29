import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { JOB_TIMEOUT_MS, MAX_EDGE, MAX_FRAMES, MAX_HEADER, MAX_INPUT, MAX_OUTPUT } from "./codec/limits.ts";
import type { Job, MagickJob, RasterCodecResult } from "./codec/types.ts";
import { collect, frame, unframe } from "./codec/wire.ts";
import { MAX_STEPS } from "./magick/registry.ts";

export type RunCodec = (
	job: Job,
	bytes: Uint8Array,
	overlay: Uint8Array | undefined,
	signal: AbortSignal | undefined,
	fonts?: readonly Uint8Array[],
) => Promise<RasterCodecResult>;
const roots = ["@imagemagick/magick-wasm", "@resvg/resvg-wasm", "pngjs", "saxes", "xmlchars"];

type RunFramed = (
	header: object,
	parts: readonly Uint8Array[],
	signal: AbortSignal | undefined,
) => Promise<RasterCodecResult>;

export function codecRunner(pluginDir: string, timeout = JOB_TIMEOUT_MS): RunCodec {
	const run = framedRunner(pluginDir, timeout);
	return (job, bytes, overlay, signal, fonts = []) => {
		const parts = overlay ? [bytes, overlay, ...fonts] : [bytes, ...fonts];
		return run({ version: 1, job, inputLength: bytes.length, overlayLength: overlay?.length ?? 0 }, parts, signal);
	};
}

export type RunMagick = (
	job: MagickJob,
	parts: readonly Uint8Array[],
	signal: AbortSignal | undefined,
) => Promise<RasterCodecResult>;
export function magickRunner(pluginDir: string, timeout = JOB_TIMEOUT_MS): RunMagick {
	const run = framedRunner(pluginDir, timeout);
	return (job, parts, signal) => run({ version: 1, job }, parts, signal);
}

function framedRunner(pluginDir: string, timeout: number): RunFramed {
	return async (header, parts, signal) => {
		signal?.throwIfAborted();
		if (
			parts.some((part) => !part.length || part.length > MAX_INPUT) ||
			parts.reduce((sum, part) => sum + part.length, 0) > 2 * MAX_INPUT
		) {
			throw Error("Image input exceeds the byte limit");
		}
		const payload = frame(header, parts);
		const root = realpathSync(pluginDir);
		const request = createRequire(`${root}/package.json`);
		const requirements = new Set([root]);
		for (const name of roots) {
			// Package exports need not expose package.json. Walk from the resolved entry back to the package directory.
			const supporting = name === "xmlchars" ? createRequire(request.resolve("saxes")) : request;
			let search = realpathSync(supporting.resolve(name));
			const ending = `/${name}`;
			while (!search.replaceAll("\\", "/").endsWith(ending) && dirname(search) !== search) search = dirname(search);
			if (!search.replaceAll("\\", "/").endsWith(ending))
				throw Error("Image codec dependency could not be resolved");
			requirements.add(search);
		}
		const child = spawn(
			process.execPath,
			[
				"--permission",
				"--no-addons",
				"--max-old-space-size=128",
				"--wasm-max-mem-pages=8192",
				...[...requirements].map((dir) => `--allow-fs-read=${dir}`),
				`${root}/codec/runner.ts`,
			],
			{ cwd: root, env: {}, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
		);
		let failure: unknown;
		let failed = false;
		const fail = (why: unknown) => {
			if (!failed) {
				failed = true;
				failure = why;
			}
			child.kill("SIGKILL");
		};
		const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
		child.once("error", () => fail(Error("Could not start the image codec")));
		const stop = () => fail(signal?.reason ?? Error("Image job aborted"));
		const timer = setTimeout(() => fail(Error("Image job timed out")), timeout).unref();
		signal?.addEventListener("abort", stop, { once: true });
		try {
			if (signal?.aborted) stop();
			const output = collect(child.stdout, 4 + MAX_HEADER + MAX_OUTPUT).catch((err) => {
				fail(err);
				return null;
			});
			const diagnostics = collect(child.stderr, 32 * 1024).catch(() =>
				fail(Error("Image codec diagnostics exceeded the limit")),
			);
			const input = pipeline(Readable.from(payload), child.stdin).catch(() =>
				fail(Error("Could not send input to the image codec")),
			);
			const [packet, code] = await Promise.all([output, closed, diagnostics, input]);
			if (failed) throw failure;
			if (code !== 0 || !packet) throw Error("Image codec stopped unexpectedly");
			return decodeOutput(packet);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await closed;
		}
	};
}

function decodeOutput(packet: Buffer): RasterCodecResult {
	const { header, bytes } = unframe(packet);
	if (header.version !== 1) throw Error("Unsupported image job response");
	if (header.ok === false && typeof header.error === "string" && header.error.length <= 160 && !bytes.length)
		throw Error(header.error);
	const { width, height, frames, info, measurements } = (header.result ?? {}) as RasterCodecResult;
	const lengths: unknown = header.lengths;
	if (
		header.ok !== true ||
		!Array.isArray(lengths) ||
		lengths.length > MAX_FRAMES ||
		!Number.isInteger(frames) ||
		frames < 1 ||
		frames > MAX_FRAMES ||
		![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= MAX_EDGE) ||
		!lengths.every((n) => Number.isInteger(n) && n > 0 && n <= MAX_OUTPUT) ||
		lengths.reduce((n, size) => n + size, 0) !== bytes.length ||
		(lengths.length > 1 && lengths.length !== frames) ||
		(info !== undefined && (!info || typeof info !== "object" || Array.isArray(info))) ||
		(measurements !== undefined &&
			(!Array.isArray(measurements) ||
				measurements.length > MAX_STEPS ||
				!measurements.every(
					(item) =>
						item &&
						Number.isInteger(item.step) &&
						item.step >= 1 &&
						item.step <= MAX_STEPS &&
						typeof item.op === "string" &&
						item.op.length <= 80 &&
						Object.hasOwn(item, "value"),
				)))
	) {
		throw Error("Invalid image job result");
	}
	let offset = 0;
	const parts = lengths.map((n) => {
		const part = bytes.subarray(offset, offset + n);
		offset += n;
		return part;
	});
	return {
		width,
		height,
		frames,
		...(info ? { info } : {}),
		...(measurements ? { measurements } : {}),
		...(parts.length > 1 ? { images: parts } : parts[0] ? { bytes: parts[0] } : {}),
	};
}
