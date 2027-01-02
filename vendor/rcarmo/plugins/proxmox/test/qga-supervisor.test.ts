import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { guestRunCommands, parseGuestRun } from "../qga-supervisor.server.ts";

const unprivilegedLinux = process.platform === "linux" && process.getuid?.() !== 0;
function run({ program, args }: { program: string; args: readonly string[] }, input = "") {
	const process = spawn("/bin/sh", ["-c", program, "fixture", ...args], { stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	process.stdout.setEncoding("utf8").on("data", (text) => {
		stdout += text;
	});
	process.stderr.setEncoding("utf8").on("data", (text) => {
		stderr += text;
	});
	process.stdin.end(input);
	return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
		process.once("error", reject);
		process.once("close", (code) => resolve({ code, stdout, stderr }));
	});
}
const encode = (script: string) => Buffer.from(script).toString("base64");

it(
	"runs a fixed transient unprivileged supervisor and keeps both streams byte-safe",
	{ skip: !unprivilegedLinux },
	async (t) => {
		const id = randomUUID();
		const root = `/tmp/pi-proxmox-run.${id}`;
		t.after(() => rm(root, { force: true, recursive: true }));
		const { start } = guestRunCommands(id, 3);
		const actual = await run(start, encode("printf '\\000\\377\\012'; printf '\\376\\012' >&2; exit 7"));
		assert.equal(actual.code, 0, actual.stderr);
		assert.deepEqual(parseGuestRun(actual.stdout, id), {
			exitCode: 7,
			stdout: Buffer.from([0, 255, 10]),
			stderr: Buffer.from([254, 10]),
		});
		assert.throws(() => parseGuestRun(actual.stdout, randomUUID()), /did not return a verified result/);
		await assert.rejects(readFile(`${root}/marker`), { code: "ENOENT" });
	},
);

it(
	"tombstones a not-yet-started run and cancels only the marked Linux process group",
	{ skip: !unprivilegedLinux },
	async (t) => {
		const pendingId = randomUUID();
		const runningId = randomUUID();
		const pendingRoot = `/tmp/pi-proxmox-run.${pendingId}`;
		const runningRoot = `/tmp/pi-proxmox-run.${runningId}`;
		t.after(async () => {
			await rm(pendingRoot, { force: true, recursive: true });
			await rm(runningRoot, { force: true, recursive: true });
		});
		const pending = guestRunCommands(pendingId, 3);
		assert.deepEqual(await run(pending.cancel), { code: 0, stdout: "pending\n", stderr: "" });
		assert.equal((await run(pending.start, encode("exit 0"))).code, 125);
		const running = guestRunCommands(runningId, 6);
		const launched = run(running.start, encode(`trap '' TERM; : > "${runningRoot}/started"; sleep 10`));
		let marker: string | undefined;
		for (let i = 0; i < 80 && !marker; i++) {
			try {
				await readFile(`${runningRoot}/started`, "utf8");
				marker = (await readFile(`${runningRoot}/marker`, "utf8")).trim();
			} catch {
				await delay(25);
			}
		}
		assert.ok(marker?.startsWith(`${runningId} `));
		const result = await run(running.cancel);
		assert.deepEqual(result, { code: 0, stdout: "stopped\n", stderr: "" });
		assert.notEqual((await launched).code, 0);
	},
);

it(
	"the in-guest watchdog ends a TERM-resistant process even without a cancel request",
	{ skip: !unprivilegedLinux },
	async (t) => {
		const id = randomUUID();
		const root = `/tmp/pi-proxmox-run.${id}`;
		t.after(() => rm(root, { force: true, recursive: true }));
		const { start } = guestRunCommands(id, 1);
		const result = await run(start, encode(`trap '' TERM; sleep 6; : > "${root}/unexpected"`));
		assert.notEqual(result.code, 0);
		await assert.rejects(readFile(`${root}/unexpected`), { code: "ENOENT" });
	},
);
