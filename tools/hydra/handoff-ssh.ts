#!/usr/bin/env node
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const limit = 64 * 1024;
const sudoPrompt = "hydra-sudo-password-v1:";
const rootReady = "hydra-ssh-root-ready-v1";
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export async function readCredential(path: string) {
	const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await fd.stat();
		if (!info.isFile() || info.uid !== process.geteuid?.() || (info.mode & 0o7777) !== 0o600 || info.size > 4096)
			throw new Error("Unsafe credential file");
		const body = Buffer.alloc(4097);
		const { bytesRead } = await fd.read(body, 0, body.length, 0);
		const raw = body.subarray(0, bytesRead);
		const value = raw.at(-1) === 10 ? raw.subarray(0, -1) : raw;
		if (!value.length || value.length > 4096 || value.includes(0) || value.includes(10) || value.includes(13))
			throw new Error("Invalid credential file");
		return value;
	} finally {
		await fd.close();
	}
}

export async function readBootstrap(maximum: number) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		const bytes = Buffer.from(chunk);
		size += bytes.length;
		if (size > maximum) throw new Error("Bootstrap exceeds transport limit");
		chunks.push(bytes);
	}
	if (size === 0) throw new Error("No bootstrap supplied");
	return Buffer.concat(chunks, size);
}

export function sshArgs(options: {
	host: string;
	user: string;
	port: number;
	knownHosts: string;
	sudo: boolean;
	password: boolean;
}) {
	const { host, user, port, knownHosts, sudo, password } = options;
	if (
		!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(host) ||
		!/^[a-z_][a-z0-9_-]*$/.test(user) ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535 ||
		!isAbsolute(knownHosts) ||
		!/^\/[A-Za-z0-9._/-]+$/.test(knownHosts)
	)
		throw new Error("Invalid SSH target");
	const root = `[ "$(id -u)" = 0 ] || exit 1; printf '%s\\n' '${rootReady}'; exec /bin/sh -s`;
	const shell = `/bin/sh -c ${quote(root)}`;
	return [
		"-F",
		"/dev/null",
		"-T",
		"-p",
		String(port),
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${knownHosts}`,
		"-o",
		"GlobalKnownHostsFile=/dev/null",
		"-o",
		"ConnectTimeout=12",
		"-o",
		"NumberOfPasswordPrompts=1",
		"-o",
		"ServerAliveInterval=20",
		"-o",
		"ServerAliveCountMax=2",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		password ? "PreferredAuthentications=password" : "BatchMode=yes",
		"-l",
		user,
		"--",
		host,
		sudo ? `/usr/bin/sudo -S -p ${quote(sudoPrompt)} -- ${shell}` : shell,
	];
}

// Keep output out of the caller. Send sudo authentication and the installer in separate writes.
export function transfer(
	child: ChildProcessWithoutNullStreams,
	block: Buffer,
	sudoPassword?: Buffer,
	timeoutMs = 180_000,
) {
	return new Promise<boolean>((result) => {
		let stdout = "";
		let stderr = "";
		let sudoSent = false;
		let sent = false;
		let failed = false;
		const stop = () => {
			failed = true;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(stop, timeoutMs);
		child.stdin.on("error", stop);
		child.on("error", () => {
			failed = true;
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			result(!failed && sent && code === 0);
		});
		child.stderr.on("data", (part: Buffer) => {
			if (sent || failed) return;
			stderr += part.toString("utf8");
			const i = stderr.indexOf(sudoPrompt);
			if (i >= 0) {
				if (sudoSent || !sudoPassword) return stop();
				stderr = stderr.slice(i + sudoPrompt.length);
				sudoSent = true;
				child.stdin.write(Buffer.concat([sudoPassword, Buffer.from("\n")]));
			}
			if (stderr.length > 16_384 || stderr.includes(sudoPrompt)) stop();
		});
		child.stdout.on("data", (part: Buffer) => {
			if (sent || failed) return;
			stdout += part.toString("utf8");
			if (
				stdout
					.split("\n")
					.slice(0, -1)
					.some((line) => line === rootReady)
			) {
				sent = true;
				child.stdin.end(block);
			} else if (stdout.length > 16_384) stop();
		});
	});
}

export async function withAskpass<T>(file: string, operation: (env: NodeJS.ProcessEnv) => Promise<T>) {
	const temp = await mkdtemp(join(tmpdir(), "hydra-askpass-"));
	const wrapper = join(temp, "askpass");
	try {
		await writeFile(
			wrapper,
			`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fileURLToPath(import.meta.url))}\n`,
			{ flag: "wx", mode: 0o700 },
		);
		return await operation({
			PATH: "/usr/bin:/bin",
			LC_ALL: "C",
			HYDRA_ASKPASS_FILE: resolve(file),
			SSH_ASKPASS: wrapper,
			SSH_ASKPASS_REQUIRE: "force",
			DISPLAY: ":hydra",
		});
	} finally {
		await rm(wrapper, { force: true });
		await rmdir(temp);
	}
}

async function main() {
	if (process.env.HYDRA_ASKPASS_FILE) {
		const value = await readCredential(process.env.HYDRA_ASKPASS_FILE);
		process.stdout.write(Buffer.concat([value, Buffer.from("\n")]));
		return true;
	}
	const { values } = parseArgs({
		options: {
			host: { type: "string" },
			user: { type: "string" },
			port: { type: "string", default: "22" },
			"known-hosts": { type: "string" },
			"password-file": { type: "string" },
			sudo: { type: "boolean", default: false },
			"sudo-password-file": { type: "string" },
		},
	});
	if (!values.host || !values.user || !values["known-hosts"] || (values["sudo-password-file"] && !values.sudo))
		return false;
	const file = values["password-file"];
	const argv = sshArgs({
		host: values.host,
		user: values.user,
		port: Number(values.port),
		knownHosts: values["known-hosts"],
		sudo: values.sudo,
		password: !!file,
	});
	const block = await readBootstrap(limit);
	const auth = values["sudo-password-file"] ? await readCredential(values["sudo-password-file"]) : undefined;
	const run = (env: NodeJS.ProcessEnv) => transfer(spawn("/usr/bin/ssh", argv, { env, stdio: "pipe" }), block, auth);
	return file ? withAskpass(file, run) : run({ PATH: "/usr/bin:/bin", LC_ALL: "C" });
}

if (import.meta.main) process.exitCode = (await main().catch(() => false)) ? 0 : 1;
