import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { type GuestEnvBackend, qgaExecutionEnv } from "../qga-env.ts";
import { QGA_CANCEL_UNCONFIRMED, QGA_COMMAND_TIMEOUT } from "../qga-limits.ts";

const unprivilegedLinux = process.platform === "linux" && process.getuid?.() !== 0;

it(
	"runs native Files and shell operations through the same bounded guest environment",
	{ skip: !unprivilegedLinux },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "qga-env-fixture-"));
		const active = new Set<() => Promise<void>>();
		const backend: GuestEnvBackend = {
			run: async (script) => {
				const answer = spawnSync("/bin/sh", ["-c", script], { cwd: root, timeout: 5000 });
				return {
					exitCode: answer.status ?? 1,
					stdout: answer.stdout ?? Buffer.alloc(0),
					stderr: answer.stderr ?? Buffer.alloc(0),
				};
			},
			hold: async (script) => {
				const child = spawn("/bin/sh", ["-c", script], { cwd: root, stdio: "ignore" });
				const exited = new Promise((resolve) => child.once("close", resolve));
				const close = async () => {
					active.delete(close);
					child.kill("SIGTERM");
					await exited;
				};
				active.add(close);
				return { close };
			},
			close: async () => {
				await Promise.all([...active].map((close) => close()));
			},
		};
		t.after(async () => {
			await backend.close(ctx);
			await rm(root, { force: true, recursive: true });
		});
		const env = qgaExecutionEnv("fixture", root, backend);
		const original = Buffer.concat([Buffer.alloc(32_768, 0xff), Buffer.from([0, 0x80, 10])]);
		assert.deepEqual(await env.writeFile("binary.bin", original, ctx), { ok: true, value: undefined });
		const read = await env.openBinaryReader("binary.bin", { noFollow: true }, ctx);
		assert.ok(read.ok, !read.ok ? `${read.error.code}: ${read.error.message}` : undefined);
		await rename(join(root, "binary.bin"), join(root, "moved.bin"));
		await writeFile(join(root, "binary.bin"), "replacement");
		assert.deepEqual(await read.value.read(32_768, 3, ctx), { ok: true, value: Buffer.from([0, 0x80, 10]) });
		await read.value.close(ctx);
		assert.deepEqual(await env.readBinaryFile("moved.bin", ctx), { ok: true, value: original });
		const listing = await env.listDir(".", ctx);
		assert.ok(listing.ok);
		assert.deepEqual(listing.value.map((item) => item.name).sort(), ["binary.bin", "moved.bin"]);
		await symlink("parents/nested/data", join(root, "link"));
		assert.ok((await env.writeFile("link", original, ctx)).ok);
		assert.equal(await readlink(join(root, "link")), "parents/nested/data");
		assert.deepEqual(await readFile(join(root, "parents/nested/data")), original);
		assert.ok((await env.appendFile("link", original, ctx)).ok);
		assert.deepEqual(await readFile(join(root, "parents/nested/data")), Buffer.concat([original, original]));
		assert.ok((await env.appendFile("new/parents/empty", "", ctx)).ok);
		assert.equal((await readFile(join(root, "new/parents/empty"))).length, 0);
		await symlink("parents", join(root, "dirlink"));
		for (const result of [
			await env.writeFile("dirlink", "no", ctx),
			await env.appendFile("parents", "no", ctx),
			await env.openBinaryReader("parents", undefined, ctx),
			await env.truncateFile("parents", 0, ctx),
		]) {
			assert.ok(!result.ok);
			assert.equal(result.error.code, "is_directory");
		}
		const blockedParent = await env.appendFile("binary.bin/missing/subfile", "no", ctx);
		assert.ok(!blockedParent.ok);
		assert.equal(blockedParent.error.code, "not_directory");
		const missing = await env.exec(["pwd"], { cwd: "missing" }, ctx);
		assert.ok(!missing.ok);
		assert.equal(missing.error.code, "spawn_error");
		assert.deepEqual(await env.exec("exit 72", undefined, ctx), { ok: true, value: { exitCode: 72 } });
		assert.ok((await env.exec(["true"], { inheritEnv: false }, ctx)).ok);
		let path = "";
		assert.ok(
			(
				await env.exec(
					`printf '%s' "$PATH"`,
					{
						env: { PATH: "/fixture/path" },
						onOutput: (piece) => {
							path += piece;
						},
					},
					ctx,
				)
			).ok,
		);
		assert.equal(path, "/fixture/path");
		const output: string[] = [];
		const result = await env.exec(
			["/bin/sh", "-c", 'printf "%s" "$MARK"; printf "%s" "$1" >&2; exit 7', "fixture", "literal ; & argument"],
			{
				env: { MARK: "value with 'quote" },
				onOutput: (piece, _context, { stream }) => {
					output.push(`${stream}:${piece}`);
				},
			},
			ctx,
		);
		assert.deepEqual(result, { ok: true, value: { exitCode: 7 } });
		assert.deepEqual(output, ["stdout:value with 'quote", "stderr:literal ; & argument"]);
	},
);

it("uses SDK timeout seconds, and distinguishes a confirmed timeout from uncertain cleanup", async () => {
	let reason = QGA_COMMAND_TIMEOUT;
	let attempts = 0;
	const env = qgaExecutionEnv("fixture", "/home/fixture", {
		run: async (_script, seconds, _context, timeoutMs) => {
			attempts++;
			assert.equal(seconds, 3);
			assert.equal(timeoutMs, 2_500);
			throw new Error(reason);
		},
		hold: async () => {
			throw new Error("unexpected read");
		},
		close: async () => {},
	});
	const tooLong = await env.exec("fixture", { timeout: 120.01 }, ctx);
	assert.ok(!tooLong.ok);
	assert.equal(tooLong.error.code, "unknown");
	assert.match(tooLong.error.message, /limited to 120 seconds/);
	for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		const invalid = await env.exec("fixture", { timeout }, ctx);
		assert.ok(!invalid.ok);
		assert.equal(invalid.error.code, "timeout");
	}
	assert.equal(attempts, 0, "invalid and over-limit durations never reach the guest");
	const timed = await env.exec("fixture", { timeout: 2.5 }, ctx);
	assert.ok(!timed.ok);
	assert.equal(timed.error.code, "timeout");
	reason = QGA_CANCEL_UNCONFIRMED;
	const unconfirmed = await env.exec("fixture", { timeout: 2.5 }, ctx);
	assert.ok(!unconfirmed.ok);
	assert.equal(unconfirmed.error.message, QGA_CANCEL_UNCONFIRMED);
	assert.notEqual(unconfirmed.error.code, "timeout");
	assert.equal(attempts, 2);
});
