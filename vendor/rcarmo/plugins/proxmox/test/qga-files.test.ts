import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	appendGuestWrite,
	commitGuestWrite,
	discardGuestWrite,
	guestFileInfo,
	holdGuestFile,
	readGuestFileRange,
	stageGuestWrite,
} from "../qga-files.ts";

const unprivilegedLinux = process.platform === "linux" && process.getuid?.() !== 0;
const run = (script: string) => spawnSync("/bin/sh", ["-c", script], { timeout: 5000 });

for (const fixture of ["installed dd", "alternate descriptor"] as const) {
	it(
		`retains the opened Linux inode after a rename, with byte ranges and no final symlink follow (${fixture})`,
		{ skip: !unprivilegedLinux },
		async (t) => {
			const id = randomUUID();
			const linkId = randomUUID();
			const lease = `/tmp/pi-proxmox-reader.${id}`;
			const root = await mkdtemp(join(tmpdir(), "qga-file-fixture-"));
			const source = join(root, "file with 'quote.bin");
			const original = Buffer.from([0x00, 0x7f, 0xff, 0x01, 0x80]);
			await writeFile(source, original);
			const alternative = fixture === "alternate descriptor";
			if (alternative) {
				await writeFile(join(root, "decoy"), "not the source");
				// Simulate dd implementations that leave stdin alone. fd 3 must not win merely because it is a file.
				await writeFile(
					join(root, "dd"),
					`#!/bin/sh
set -eu
exec 3<"$(dirname -- "$0")/decoy"
exec 4<"\${1#if=}"
exec 5>"\${2#of=}"
`,
					{ mode: 0o700 },
				);
			}
			const running = spawn("/bin/sh", ["-c", holdGuestFile(source, id, true)], {
				stdio: "ignore",
				env: alternative ? { ...process.env, PATH: `${root}:${process.env.PATH}` } : process.env,
			});
			const closed = new Promise((resolve) => running.once("close", resolve));
			t.after(async () => {
				running.kill("SIGTERM");
				await closed;
				await rm(lease, { force: true, recursive: true });
				await rm(`/tmp/pi-proxmox-reader.${linkId}`, { force: true, recursive: true });
				await rm(root, { force: true, recursive: true });
			});
			let marker: string | undefined;
			for (let i = 0; i < 80; i++) {
				marker = await readFile(`${lease}/marker`, "utf8").catch(() => undefined);
				if (marker || running.exitCode !== null) break;
				await delay(25);
			}
			assert.ok(marker, `reader did not publish its inode marker (exit ${running.exitCode})`);
			if (alternative) assert.match(marker, /^\d+ \d+ 4 \d+:\d+\n$/);
			await rename(source, join(root, "moved"));
			await writeFile(source, "replacement");
			const status = run(guestFileInfo(id));
			assert.equal(status.status, 0, String(status.stderr));
			assert.match(status.stdout.toString(), /^5:[0-9]+\n$/);
			const read = run(readGuestFileRange(id, 1, 3));
			assert.equal(read.status, 0, String(read.stderr));
			assert.deepEqual(read.stdout, original.subarray(1, 4));
			if (alternative) {
				await writeFile(`${lease}/marker`, marker.replace(/^(\d+ \d+) 4 /, "$1 3 "));
				assert.equal(run(guestFileInfo(id)).status, 74, "an unrelated descriptor cannot satisfy the pinned inode");
			}
			const link = join(root, "symlink");
			await symlink(source, link);
			assert.equal(run(holdGuestFile(link, linkId, true)).status, 74);
			assert.throws(() => readGuestFileRange(id, 0, 262_145), /Invalid bounded guest file operation/);
		},
	);
}

it(
	"appends binary chunks with exact offsets and publishes a replacement only after commit",
	{ skip: !unprivilegedLinux },
	async (t) => {
		const id = randomUUID();
		const root = await mkdtemp(join(tmpdir(), "qga-write-fixture-"));
		t.after(() => rm(root, { force: true, recursive: true }));
		const target = join(root, "target ';name.bin");
		const first = Buffer.alloc(32 * 1024, 0xff);
		const second = Buffer.from([0, 0x7f, 0x80, 10]);
		await writeFile(target, "previous");
		assert.equal(run(stageGuestWrite(target, id)).status, 0);
		assert.equal(run(appendGuestWrite(target, id, 0, first)).status, 0);
		assert.equal(run(appendGuestWrite(target, id, 0, first)).status, 73, "a sent chunk is not replayed");
		assert.equal(run(appendGuestWrite(target, id, first.length, second)).status, 0);
		assert.equal(await readFile(target, "utf8"), "previous");
		assert.equal(run(commitGuestWrite(target, id, first.length)).status, 73);
		assert.equal(run(commitGuestWrite(target, id, first.length + second.length)).status, 0);
		assert.deepEqual(await readFile(target), Buffer.concat([first, second]));
		assert.equal(run(discardGuestWrite(target, id)).status, 0);
		assert.deepEqual(await readFile(target), Buffer.concat([first, second]));
		assert.throws(
			() => appendGuestWrite(target, id, 0, Buffer.alloc(32_769)),
			/Invalid bounded guest file operation/,
		);
	},
);
