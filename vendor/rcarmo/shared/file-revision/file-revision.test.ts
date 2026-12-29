import { describe, expect, test } from "bun:test";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdtemp, open, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import {
	createFileRevisionGuard,
	decodeStrictUtf8,
	fileRevision,
	type GuardedRevisionEnv,
	type RevisionReaderEnv,
	readRevisionBytes,
	readRevisionText,
} from "./server.ts";

function makeFsEnv(id = "local-test"): GuardedRevisionEnv & {
	writeFile(path: string, bytes: Uint8Array): Promise<void>;
} {
	return {
		id,
		async openBinaryReader(path, options) {
			try {
				if (options?.noFollow) {
					const st = await lstat(path);
					if (st.isSymbolicLink()) {
						return {
							ok: false,
							error: Object.assign(new Error("Symbolic link refused"), { code: "invalid" as const }),
						};
					}
					if (st.isDirectory()) {
						return {
							ok: false,
							error: Object.assign(new Error("Is a directory"), { code: "is_directory" as const }),
						};
					}
				}
				const flags = fsConstants.O_RDONLY | (options?.noFollow ? (fsConstants.O_NOFOLLOW ?? 0) : 0);
				const handle = await open(path, flags);
				return {
					ok: true,
					value: {
						info: async () => {
							const st = await handle.stat();
							return {
								ok: true,
								value: {
									name: basename(path),
									path,
									kind: st.isDirectory() ? ("directory" as const) : ("file" as const),
									size: st.size,
									mtimeMs: st.mtimeMs,
								},
							};
						},
						read: async (offset, length) => {
							const buf = new Uint8Array(length);
							const { bytesRead } = await handle.read(buf, 0, length, offset);
							return { ok: true, value: buf.subarray(0, bytesRead) };
						},
						scanLines: async () => {
							throw new Error("unused");
						},
						close: async () => {
							await handle.close();
						},
					},
				};
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				return {
					ok: false,
					error: Object.assign(new Error(err instanceof Error ? err.message : String(err)), {
						code:
							code === "ENOENT"
								? ("not_found" as const)
								: code === "ELOOP"
									? ("invalid" as const)
									: ("unknown" as const),
					}),
				};
			}
		},
		async writeFile(path, bytes) {
			await writeFile(path, bytes);
		},
	};
}

describe("shared/file-revision", () => {
	test("preserves UTF-8 BOM and CRLF line endings byte-for-byte while rejecting NUL and invalid UTF-8", () => {
		const text = "\uFEFF## Backlog\r\n\r\n- [ ] Keep exact bytes\r\n";
		const encoded = new TextEncoder().encode(text);
		expect(Array.from(encoded.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
		const decoded = decodeStrictUtf8(encoded, 1024);
		expect(decoded).toBe(text);
		expect(new TextEncoder().encode(decoded)).toEqual(encoded);

		expect(() => decodeStrictUtf8(new Uint8Array([0x61, 0x00, 0x62]), 1024)).toThrow(/Binary file/);
		expect(() => decodeStrictUtf8(new Uint8Array([0xff, 0xfe]), 1024)).toThrow(/not valid UTF-8/);
		expect(() => decodeStrictUtf8(encoded, 8)).toThrow(/size limit/);
	});

	test("binds fileRevision to both canonical path and raw bytes", () => {
		const bytes = new TextEncoder().encode("same text\n");
		const revA = fileRevision("/work/a.md", bytes);
		const revB = fileRevision("/work/b.md", bytes);
		expect(revA).toHaveLength(64);
		expect(revA).not.toBe(revB);
		expect(fileRevision("/work/a.md", bytes)).toBe(revA);
	});

	test("reads regular files with noFollow, returns undefined for missing files and rejects symlinks", async () => {
		const dir = await mkdtemp(join(tmpdir(), "file-revision-test-"));
		try {
			const env = makeFsEnv();
			const missing = await readRevisionText(env, join(dir, "missing.md"), 4096, ctx);
			expect(missing).toBeUndefined();

			const target = join(dir, "board.md");
			const raw = "\uFEFF## Todo\r\n- [ ] Task\r\n";
			await writeFile(target, Buffer.from(raw, "utf8"));

			const snap = await readRevisionText(env, target, 4096, ctx);
			expect(snap).toBeDefined();
			expect(snap?.content).toBe(raw);
			expect(snap?.revision).toBe(fileRevision(target, Buffer.from(raw, "utf8")));

			const link = join(dir, "alias.md");
			await symlink(target, link);
			await expect(readRevisionBytes(env, link, 4096, ctx)).rejects.toThrow(/Symbolic link/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("detects mid-read size or mtime changes and always closes the reader on success and error", async () => {
		let closed = 0;
		let statCalls = 0;
		const raceEnv: RevisionReaderEnv = {
			openBinaryReader: async (_path, options) => {
				expect(options?.noFollow).toBe(true);
				return {
					ok: true,
					value: {
						info: async () => {
							statCalls += 1;
							return {
								ok: true,
								value: {
									name: "race.md",
									path: "/work/race.md",
									kind: "file",
									size: 5,
									mtimeMs: statCalls === 1 ? 100 : 200,
								},
							};
						},
						read: async (offset) => ({
							ok: true,
							value: offset === 0 ? new TextEncoder().encode("hello") : new Uint8Array(0),
						}),
						scanLines: async () => {
							throw new Error("unused");
						},
						close: async () => {
							closed += 1;
						},
					},
				};
			},
		};
		await expect(readRevisionBytes(raceEnv, "/work/race.md", 64, ctx)).rejects.toThrow(/changed while it was read/);
		expect(closed).toBe(1);

		let limitClosed = 0;
		const oversizeEnv: RevisionReaderEnv = {
			openBinaryReader: async () => ({
				ok: true,
				value: {
					info: async () => ({
						ok: true,
						value: { name: "big.md", path: "/work/big.md", kind: "file", size: 128, mtimeMs: 1 },
					}),
					read: async () => ({ ok: true, value: new Uint8Array(0) }),
					scanLines: async () => {
						throw new Error("unused");
					},
					close: async () => {
						limitClosed += 1;
					},
				},
			}),
		};
		await expect(readRevisionBytes(oversizeEnv, "/work/big.md", 32, ctx)).rejects.toThrow(/size limit/);
		expect(limitClosed).toBe(1);

		let growClosed = 0;
		const grownEnv: RevisionReaderEnv = {
			openBinaryReader: async () => ({
				ok: true,
				value: {
					info: async () => ({
						ok: true,
						value: { name: "grow.md", path: "/work/grow.md", kind: "file", size: 4, mtimeMs: 1 },
					}),
					read: async (offset) => ({
						ok: true,
						value: offset === 0 ? new TextEncoder().encode("0123456789") : new Uint8Array(0),
					}),
					scanLines: async () => {
						throw new Error("unused");
					},
					close: async () => {
						growClosed += 1;
					},
				},
			}),
		};
		await expect(readRevisionBytes(grownEnv, "/work/grow.md", 8, ctx)).rejects.toThrow(/size limit/);
		expect(growClosed).toBe(1);
	});

	test("serialises concurrent saves, refuses missing or stale files without writing, and releases after errors", async () => {
		const dir = await mkdtemp(join(tmpdir(), "file-revision-guard-"));
		try {
			const env = makeFsEnv();
			const path = join(dir, "notes.md");
			await writeFile(path, "v1\n", "utf8");
			const initial = await readRevisionText(env, path, 4096, ctx);
			expect(initial).toBeDefined();

			const guard = createFileRevisionGuard();
			const started = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const inFlight = guard.checkAndWrite({
				env,
				path,
				expectedRevision: initial!.revision,
				maxBytes: 4096,
				ctx,
				write: async () => {
					expect(guard.isSaving(env.id, path)).toBe(true);
					started.resolve();
					await gate.promise;
					const next = new TextEncoder().encode("v2\n");
					await env.writeFile(path, next);
					return fileRevision(path, next);
				},
			});

			await started.promise;
			const concurrent = await guard.checkAndWrite({
				env,
				path,
				expectedRevision: initial!.revision,
				maxBytes: 4096,
				ctx,
				write: async () => "never",
			});
			expect(concurrent).toEqual({ ok: false, reason: "busy" });

			gate.resolve();
			const firstDone = await inFlight;
			expect(firstDone.ok).toBe(true);
			expect(guard.isSaving(env.id, path)).toBe(false);

			// Stale revision does not call write and returns current snapshot.
			let staleWrote = false;
			const stale = await guard.checkAndWrite({
				env,
				path,
				expectedRevision: initial!.revision,
				maxBytes: 4096,
				ctx,
				write: async () => {
					staleWrote = true;
				},
			});
			expect(staleWrote).toBe(false);
			expect(stale.ok).toBe(false);
			if (!stale.ok && stale.reason === "stale") {
				expect(decodeStrictUtf8(stale.current.bytes, 4096)).toBe("v2\n");
			} else {
				throw new Error("Expected stale result");
			}

			// Throwing inside write releases the guard slot.
			const v2Rev = fileRevision(path, new TextEncoder().encode("v2\n"));
			await expect(
				guard.checkAndWrite({
					env,
					path,
					expectedRevision: v2Rev,
					maxBytes: 4096,
					ctx,
					write: async () => {
						throw new Error("disk full");
					},
				}),
			).rejects.toThrow("disk full");
			expect(guard.isSaving(env.id, path)).toBe(false);

			// Deleted file returns missing and does not recreate it.
			await unlink(path);
			let missingWrote = false;
			const missing = await guard.checkAndWrite({
				env,
				path,
				expectedRevision: v2Rev,
				maxBytes: 4096,
				ctx,
				write: async () => {
					missingWrote = true;
				},
			});
			expect(missing).toEqual({ ok: false, reason: "missing" });
			expect(missingWrote).toBe(false);
			expect(await readRevisionBytes(env, path, 4096, ctx)).toBeUndefined();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
