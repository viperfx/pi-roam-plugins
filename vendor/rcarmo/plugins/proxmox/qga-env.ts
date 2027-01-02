import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import {
	appendGuestFile,
	appendGuestWrite,
	commitGuestWrite,
	discardGuestWrite,
	guestFileInfo,
	guestShellArg,
	holdGuestFile,
	prepareGuestWrite,
	readGuestFileRange,
	stageGuestWrite,
} from "./qga-files.ts";
import { QGA_CANCEL_UNCONFIRMED, QGA_COMMAND_TIMEOUT, QGA_READ_CHUNK, QGA_WRITE_CHUNK } from "./qga-limits.ts";

export type GuestRunResult = { exitCode: number; stdout: Uint8Array; stderr: Uint8Array };
export type GuestEnvBackend = {
	run(script: string, seconds: number, context: Context, timeoutMs?: number): Promise<GuestRunResult>;
	hold(script: string, seconds: number, context: Context): Promise<{ close(context: Context): Promise<void> }>;
	close(context: Context): Promise<void>;
};

type FileError = Extract<Awaited<ReturnType<ExecutionEnv["fileInfo"]>>, { ok: false }>["error"];
type FileInfo = Extract<Awaited<ReturnType<ExecutionEnv["fileInfo"]>>, { ok: true }>["value"];
type Reader = Extract<Awaited<ReturnType<ExecutionEnv["openBinaryReader"]>>, { ok: true }>["value"];
type ExecError = Extract<Awaited<ReturnType<ExecutionEnv["exec"]>>, { ok: false }>["error"];
const MAX_FILE = 16 * 1024 * 1024;
const FILE_CODES = new Map<number, FileError["code"]>([
	[71, "not_directory"],
	[72, "is_directory"],
	[73, "permission_denied"],
	[74, "not_found"],
	[75, "invalid"],
]);
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const OK = <T>(value: T) => ({ ok: true as const, value });
const failure = (code: FileError["code"], message: string, path?: string) =>
	Object.assign(new Error(message), { code, path });
const FILE = <T = never>(error: FileError): { ok: true; value: T } | { ok: false; error: FileError } => ({
	ok: false,
	error,
});
const unsupported = () => FILE(failure("not_supported", "This operation is not supported on the Proxmox guest."));
const invalid = (path?: string) => failure("invalid", "Invalid bounded Proxmox guest file operation.", path);
const text = (value: Uint8Array) => Buffer.from(value).toString("utf8");

export function qgaExecutionEnv(id: string, cwd: string, backend: GuestEnvBackend): ExecutionEnv {
	const pathOf = (path: string) => {
		if (path.includes("\0") || Buffer.byteLength(path) > 4096) throw invalid(path);
		return posix.resolve(env.cwd, path);
	};
	function fileFailure(error: unknown, ctx: Context, path?: string) {
		if (ctx.abortSignal?.aborted) return failure("aborted", "Guest file operation cancelled.", path);
		if (error instanceof Error && "code" in error) return error as FileError;
		return failure("unknown", "The Proxmox guest file operation failed.", path);
	}
	async function operation<T>(ctx: Context, fn: () => T | Promise<T>, path?: string) {
		try {
			ctx.abortSignal?.throwIfAborted();
			return OK(await fn());
		} catch (error) {
			return FILE<T>(fileFailure(error, ctx, path));
		}
	}
	async function checked(script: string, ctx: Context, path?: string) {
		const answer = await backend.run(`export LC_ALL=C\numask 077\n${script}`, 10, ctx);
		if (answer.exitCode !== 0) {
			const code = FILE_CODES.get(answer.exitCode) ?? "unknown";
			throw failure(code, "The Proxmox guest file operation was refused.", path);
		}
		return answer.stdout;
	}
	const pathArg = (path: string) => guestShellArg(pathOf(path));
	function metadata(path: string, kind: string, sizeText: string, mtimeText: string): FileInfo {
		const size = Number(sizeText);
		const mtimeMs = Math.trunc(Number(mtimeText) * 1000);
		if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(mtimeMs) || !["f", "d", "l"].includes(kind))
			throw invalid(path);
		return {
			path,
			name: posix.basename(path),
			kind: kind === "f" ? "file" : kind === "d" ? "directory" : "symlink",
			size,
			mtimeMs,
		};
	}
	async function info(path: string, ctx: Context) {
		const selected = pathOf(path);
		const p = guestShellArg(selected);
		const result = text(
			await checked(
				`if [ -L ${p} ]; then kind=l; elif [ -f ${p} ]; then kind=f; elif [ -d ${p} ]; then kind=d; else exit 74; fi
printf '%s:' "$kind"
stat -c '%s:%Y' -- ${p}`,
				ctx,
				selected,
			),
		)
			.trim()
			.split(":");
		if (result.length !== 3) throw invalid(selected);
		return metadata(selected, result[0]!, result[1]!, result[2]!);
	}
	async function list(path: string, ctx: Context) {
		const selected = pathOf(path);
		const p = guestShellArg(selected);
		const raw = text(
			await checked(
				`[ -d ${p} ] || exit 71
find -H ${p} -mindepth 1 -maxdepth 1 \\( -type f -o -type d -o -type l \\) -printf '%p\\0%y\\0%s\\0%T@\\0'`,
				ctx,
				selected,
			),
		);
		const columns = raw.split("\0");
		if (columns.pop() !== "" || columns.length % 4 !== 0) throw invalid(selected);
		const items: FileInfo[] = [];
		for (let i = 0; i < columns.length; i += 4) {
			const name = columns[i]!;
			if (posix.dirname(name) !== selected) throw invalid(selected);
			items.push(metadata(name, columns[i + 1]!, columns[i + 2]!, columns[i + 3]!));
		}
		return items;
	}
	async function all(reader: Reader, ctx: Context) {
		const before = await reader.info(ctx);
		if (!before.ok) throw before.error;
		if (before.value.size > MAX_FILE) throw invalid(before.value.path);
		const pieces: Uint8Array[] = [];
		for (let at = 0; at < before.value.size; ) {
			const piece = await reader.read(at, Math.min(QGA_READ_CHUNK, before.value.size - at), ctx);
			if (!piece.ok) throw piece.error;
			if (piece.value.length === 0) break;
			pieces.push(piece.value);
			at += piece.value.length;
		}
		return Buffer.concat(pieces);
	}
	async function binary(path: string, ctx: Context) {
		const reader = await env.openBinaryReader(path, undefined, ctx);
		if (!reader.ok) throw reader.error;
		try {
			return await all(reader.value, ctx);
		} finally {
			await reader.value.close(ctx);
		}
	}
	async function writePath(path: string, ctx: Context) {
		const resolved = text(await checked(`realpath -mz -- ${pathArg(path)} || exit 75`, ctx, path)).split("\0");
		if (resolved.length !== 2 || !resolved[0]?.startsWith("/")) throw invalid(path);
		return resolved[0];
	}

	async function write(path: string, contents: string | Uint8Array, ctx: Context) {
		const bytes = Buffer.from(contents);
		if (bytes.length > MAX_FILE) throw invalid(path);
		const staged = randomUUID();
		const chosen = await writePath(path, ctx);
		try {
			await checked(stageGuestWrite(chosen, staged), ctx, chosen);
			for (let offset = 0; offset < bytes.length; offset += QGA_WRITE_CHUNK)
				await checked(
					appendGuestWrite(chosen, staged, offset, bytes.subarray(offset, offset + QGA_WRITE_CHUNK)),
					ctx,
					chosen,
				);
			await checked(commitGuestWrite(chosen, staged, bytes.length), ctx, chosen);
		} catch (error) {
			if (!ctx.abortSignal?.aborted)
				await checked(discardGuestWrite(chosen, staged), ctx, chosen).catch(() => undefined);
			throw error;
		}
	}
	function lines(bytes: Uint8Array) {
		const decoded = new TextDecoder().decode(bytes);
		const rows = decoded.split("\n");
		return rows
			.map((row, i) => ({ text: row.endsWith("\r") ? row.slice(0, -1) : row, terminated: i < rows.length - 1 }))
			.filter((row) => row.terminated || row.text !== "");
	}
	const mutation = (script: () => string, ctx: Context, path: string) =>
		operation(
			ctx,
			async () => {
				await checked(script(), ctx, path);
			},
			path,
		);
	const tmpName = (value: string | undefined, otherwise: string) => {
		const name = value ?? otherwise;
		if (!/^[a-zA-Z0-9_.-]{0,80}$/.test(name)) throw invalid();
		return name;
	};
	const env: ExecutionEnv = {
		id,
		cwd,
		absolutePath: (path, ctx) => operation(ctx, () => pathOf(path), path),
		joinPath: (parts, ctx) => operation(ctx, () => posix.join(...parts)),
		canonicalPath: (path, ctx) =>
			operation(
				ctx,
				async () => {
					const bytes = await checked(`realpath -ez -- ${pathArg(path)} || exit 74`, ctx, path);
					const name = text(bytes).split("\0");
					if (name.length !== 2 || !name[0]?.startsWith("/")) throw invalid(path);
					return name[0];
				},
				path,
			),
		fileInfo: (path, ctx) => operation(ctx, () => info(path, ctx), path),
		listDir: (path, ctx) => operation(ctx, () => list(path, ctx), path),
		openDirReader: (path, ctx) =>
			operation(
				ctx,
				async () => {
					const entries = await list(path, ctx);
					let at = 0;
					let closed = false;
					return {
						next: (count: number, context: Context) =>
							operation(
								context,
								() => {
									if (closed || !Number.isSafeInteger(count) || count < 1) throw invalid(path);
									const next = entries.slice(at, at + count);
									at += next.length;
									return { entries: next, done: at === entries.length };
								},
								path,
							),
						close: async () => {
							closed = true;
						},
					};
				},
				path,
			),
		openBinaryReader: (path, options, ctx) =>
			operation(
				ctx,
				async () => {
					const selected = pathOf(path);
					const arg = guestShellArg(selected);
					await checked(
						`[ ! -d ${arg} ] || exit 72\n[ -f ${arg} ] || exit 74${options?.noFollow ? `\n[ ! -L ${arg} ] || exit 75` : ""}`,
						ctx,
						selected,
					);
					const lease = randomUUID();
					const opened = await backend.hold(holdGuestFile(selected, lease, options?.noFollow === true), 120, ctx);
					let closed = false;
					const inspect = async (context: Context) => {
						if (closed) throw invalid(selected);
						const parts = text(await checked(guestFileInfo(lease), context, selected))
							.trim()
							.split(":");
						if (parts.length !== 2) throw invalid(selected);
						return metadata(selected, "f", parts[0]!, parts[1]!);
					};
					try {
						for (let attempt = 0; ; attempt++) {
							try {
								await inspect(ctx);
								break;
							} catch (error) {
								if (attempt === 4 || ctx.abortSignal?.aborted) throw error;
								await delay(50, undefined, { signal: ctx.abortSignal });
							}
						}
					} catch (error) {
						await opened.close(ctx);
						throw error;
					}
					const reader: Reader = {
						info: (context) => operation(context, () => inspect(context), selected),
						read: (offset, length, context) =>
							operation(
								context,
								async () => {
									if (
										closed ||
										!Number.isSafeInteger(offset) ||
										offset < 0 ||
										!Number.isSafeInteger(length) ||
										length < 0 ||
										length > MAX_FILE
									)
										throw invalid(selected);
									const parts: Uint8Array[] = [];
									for (let at = 0; at < length; at += QGA_READ_CHUNK) {
										const count = Math.min(QGA_READ_CHUNK, length - at);
										const next = await checked(
											readGuestFileRange(lease, offset + at, count),
											context,
											selected,
										);
										if (next.length > count) throw invalid(selected);
										parts.push(next);
										if (next.length < count) break;
									}
									return Buffer.concat(parts);
								},
								selected,
							),
						scanLines: ({ startLine, endLine }, context) =>
							operation(
								context,
								async () => {
									if (
										!Number.isSafeInteger(startLine) ||
										startLine < 0 ||
										(endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine))
									)
										throw invalid(selected);
									const bytes = await all(reader, context);
									const starts = [0];
									for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1))
										starts.push(at + 1);
									const start = starts[startLine] ?? bytes.length;
									const end =
										endLine === startLine
											? start
											: endLine !== undefined && starts[endLine]
												? starts[endLine]! - 1
												: bytes.length;
									const firstLineEnd = Math.min(
										end,
										starts[startLine + 1] === undefined ? bytes.length : starts[startLine + 1]! - 1,
									);
									const lastLineStart =
										end === start
											? start
											: (starts[Math.min(starts.length - 1, (endLine ?? starts.length) - 1)] ?? start);
									return {
										newlines: starts.length - 1,
										start,
										end,
										firstLineEnd,
										lastLineStart,
										selectedBytes: Buffer.byteLength(
											new TextDecoder("utf-8", { ignoreBOM: start !== 0 }).decode(
												bytes.subarray(start, end),
											),
										),
										firstLineBytes: Buffer.byteLength(
											new TextDecoder("utf-8", { ignoreBOM: start !== 0 }).decode(
												bytes.subarray(start, firstLineEnd),
											),
										),
									};
								},
								selected,
							),
						close: async (context) => {
							if (!closed) {
								closed = true;
								await opened.close(context);
							}
						},
					};
					return reader;
				},
				path,
			),
		readBinaryFile: (path, ctx) => operation(ctx, () => binary(path, ctx), path),
		readTextFile: (path, ctx) => operation(ctx, async () => new TextDecoder().decode(await binary(path, ctx)), path),
		readTextLines: (path, options, ctx) =>
			operation(
				ctx,
				async () =>
					lines(await binary(path, ctx))
						.slice(0, options?.maxLines)
						.map((row) => row.text),
				path,
			),
		openTextLineReader: (path, ctx) =>
			operation(
				ctx,
				async () => {
					const rows = lines(await binary(path, ctx));
					let at = 0;
					return {
						readLine: (context: Context) => operation(context, () => rows[at++], path),
						close: async () => {
							at = rows.length;
						},
					};
				},
				path,
			),
		writeFile: (path, content, ctx) => operation(ctx, () => write(path, content, ctx), path),
		appendFile: (path, content, ctx) =>
			operation(
				ctx,
				async () => {
					const bytes = Buffer.from(content);
					if (bytes.length > MAX_FILE) throw invalid(path);
					const chosen = await writePath(path, ctx);
					await checked(prepareGuestWrite(chosen), ctx, path);
					if (!bytes.length) await checked(appendGuestFile(chosen, bytes), ctx, path);
					for (let offset = 0; offset < bytes.length; offset += QGA_WRITE_CHUNK)
						await checked(appendGuestFile(chosen, bytes.subarray(offset, offset + QGA_WRITE_CHUNK)), ctx, path);
				},
				path,
			),
		truncateFile: (path, size, ctx) =>
			mutation(
				() => {
					if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE) throw invalid(path);
					return `[ ! -d ${pathArg(path)} ] || exit 72\n[ -f ${pathArg(path)} ] || exit 74\ntruncate -c -s ${size} -- ${pathArg(path)}`;
				},
				ctx,
				path,
			),
		flushFile: (path, ctx) => mutation(() => `sync -- ${pathArg(path)}`, ctx, path),
		flushDir: (path, ctx) =>
			mutation(() => `[ -d ${pathArg(path)} ] || exit 71\nsync -- ${pathArg(path)}`, ctx, path),
		renameFile: (source, destination, ctx) =>
			mutation(() => `mv -fT -- ${pathArg(source)} ${pathArg(destination)}`, ctx, source),
		createDir: (path, options, ctx) =>
			mutation(() => `mkdir ${options?.recursive ? "-p" : ""} -- ${pathArg(path)}`, ctx, path),
		remove: (path, options, ctx) =>
			mutation(
				() => {
					if (pathOf(path) === "/") throw invalid(path);
					return `rm ${options?.recursive ? "-r" : ""} ${options?.force ? "-f" : ""} -- ${pathArg(path)}`;
				},
				ctx,
				path,
			),
		exists: (path, ctx) =>
			operation(
				ctx,
				async () =>
					text(
						await checked(
							`if [ -e ${pathArg(path)} ] || [ -L ${pathArg(path)} ]; then printf 1; else printf 0; fi`,
							ctx,
						),
					) === "1",
				path,
			),
		createTempDir: (prefix, ctx) =>
			operation(ctx, async () =>
				text(
					await checked(`mktemp -d -- ${guestShellArg(`/tmp/${tmpName(prefix, "pi-proxmox")}.XXXXXXXX`)}`, ctx),
				).trim(),
			),
		createTempFile: (options, ctx) =>
			operation(ctx, async () =>
				text(
					await checked(
						`mktemp --suffix=${guestShellArg(tmpName(options?.suffix, ""))} -- ${guestShellArg(`/tmp/${tmpName(options?.prefix, "pi-proxmox")}.XXXXXXXX`)}`,
						ctx,
					),
				).trim(),
			),
		watch: async () => unsupported(),
		cleanup: (ctx) => backend.close(ctx),
		exec: async (command, options, ctx) => {
			const fail = (code: ExecError["code"], message: string) => ({
				ok: false as const,
				error: Object.assign(new Error(message), { code }),
			});
			try {
				ctx.abortSignal?.throwIfAborted();
				const selected = pathOf(options?.cwd ?? env.cwd);
				const seconds = options?.timeout ?? 120;
				if (!Number.isFinite(seconds) || seconds <= 0)
					return fail("timeout", "Guest command timeout must be a positive, finite number of seconds.");
				if (seconds > 120) return fail("unknown", "Proxmox guest commands are limited to 120 seconds.");
				const spawnFailure = `pi-qga-cwd:${randomUUID()}`;
				const entries = Object.entries(options?.env ?? {});
				if (!entries.some(([key]) => key === "PATH")) entries.unshift(["PATH", DEFAULT_PATH]);
				const vars = entries.map(([name, value]) => {
					if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw invalid();
					return guestShellArg(`${name}=${value}`);
				});
				const args = typeof command === "string" ? ["/bin/sh", "-c", command] : command;
				if (!args.length || !args[0]) throw invalid();
				const result = await backend.run(
					`cd -- ${guestShellArg(selected)} 2>/dev/null || { printf '%s' ${guestShellArg(spawnFailure)} >&2; exit 72; }\nexec /usr/bin/env ${options?.inheritEnv === false ? "-i" : ""} -- ${vars.join(" ")} ${args.map(guestShellArg).join(" ")}`,
					Math.ceil(seconds),
					ctx,
					Math.ceil(seconds * 1000),
				);
				const stdout = new TextDecoder().decode(result.stdout);
				const stderr = new TextDecoder().decode(result.stderr);
				if (result.exitCode === 72 && !stdout && stderr === spawnFailure)
					return fail("spawn_error", "The Proxmox guest working directory is unavailable.");
				if (stdout) options?.onOutput?.(stdout, ctx, { stream: "stdout" });
				if (stderr) options?.onOutput?.(stderr, ctx, { stream: "stderr" });
				if (
					options?.spill &&
					(result.stdout.length + result.stderr.length > options.spill.afterBytes ||
						(stdout + stderr).split("\n").length > options.spill.afterLines)
				) {
					const spill = await env.createTempFile({ prefix: "pi-proxmox-output" }, ctx);
					if (!spill.ok) throw spill.error;
					await write(spill.value, Buffer.concat([result.stdout, result.stderr]), ctx);
					return OK({ exitCode: result.exitCode, spillPath: spill.value });
				}
				return OK({ exitCode: result.exitCode });
			} catch (error) {
				const details = error instanceof Error ? error.message : "";
				if (details.includes(QGA_CANCEL_UNCONFIRMED))
					return fail(ctx.abortSignal?.aborted ? "aborted" : "unknown", QGA_CANCEL_UNCONFIRMED);
				if (details.includes(QGA_COMMAND_TIMEOUT) || (error instanceof Error && error.name === "TimeoutError"))
					return fail("timeout", QGA_COMMAND_TIMEOUT);
				return fail(
					ctx.abortSignal?.aborted ? "aborted" : "unknown",
					"The Proxmox guest command did not complete successfully.",
				);
			}
		},
	};
	return env;
}
