import { once } from "node:events";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { PortainerAuthConfig } from "./client.ts";
import { dockerRequest } from "./machine-client.server.ts";
import { field, fullId, PI_ENV, refused } from "./machine-policy.ts";
import { dockerChannel, dockerRoute, upgradeDocker } from "./machine-wire.server.ts";
import { PI_ENV_LICENSE, PI_ENV_NOTICES } from "./sandbox-daemon-notices.ts";
import { BOOTSTRAP_DIR, BOOTSTRAP_PATH, SANDBOX_HOME } from "./sandbox-policy.ts";
import { digestOf } from "./sandbox-registry.server.ts";
import { MAX_DAEMON } from "./sandbox-release.server.ts";

const LICENSE = `${BOOTSTRAP_DIR}/LICENSE.pi-env`;
const NOTICES = `${BOOTSTRAP_DIR}/THIRD_PARTY_NOTICES.pi-env.md`;
const STAGED = `${BOOTSTRAP_DIR}/.pi-env-setup`;
const LIMIT = 45_000;

const quote = (literal: string) => `'${literal.replaceAll("'", "'\\''")}'`;
const installScript = [
	`test "$(stat -c '%u:%g:%a' ${BOOTSTRAP_DIR})" = 0:0:755`,
	`test ! -e ${STAGED} && test ! -e ${PI_ENV} && test ! -e ${LICENSE} && test ! -e ${NOTICES}`,
	"umask 077; set -C",
	// Read exactly the approved byte length, not to EOF; HTTP/TLS half-close is not required.
	`head -c "$1" > ${STAGED}`,
	`test "$(stat -c '%s' ${STAGED})" = "$1"`,
	`printf '%s' ${quote(PI_ENV_LICENSE)} > ${LICENSE}`,
	`printf '%s' ${quote(PI_ENV_NOTICES)} > ${NOTICES}`,
	`chmod 444 ${LICENSE} ${NOTICES}; chmod 555 ${STAGED}; mv ${STAGED} ${PI_ENV}`,
].join("\n");
const checkScript = [
	`stat -c '%u:%g:%a' ${BOOTSTRAP_DIR} ${PI_ENV} ${LICENSE} ${NOTICES}`,
	`cat ${PI_ENV} ${LICENSE} ${NOTICES}`,
].join("\n");
const homeScript = `umask 077; set -C; : > ${SANDBOX_HOME}/.pi-roam-bootstrap-check; rm ${SANDBOX_HOME}/.pi-roam-bootstrap-check`;

export function bootstrapExec(phase: "install" | "verify" | "home", size: number, user: string) {
	if (phase === "install" && (!Number.isSafeInteger(size) || size < 1 || size > MAX_DAEMON))
		throw refused("the pi-env console payload exceeded its setup limit");
	if (!/^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/.test(user))
		throw refused("a numeric, non-root sandbox account is required");
	const script = phase === "install" ? installScript : phase === "verify" ? checkScript : homeScript;
	const cmd = ["/bin/sh", "-eu", "-c", script, "pi-roam-stock-setup", ...(phase === "install" ? [String(size)] : [])];
	return {
		AttachStdin: phase === "install",
		AttachStdout: true,
		AttachStderr: true,
		Privileged: false,
		Tty: false,
		WorkingDir: "/",
		User: phase === "home" ? user : "0:0",
		Env: [`PATH=${BOOTSTRAP_PATH}`],
		Cmd: cmd,
	};
}

/** Bound aggregate bytes, including discarded stderr. Wait for writes one chunk at a time. */
export async function transferConsole(
	socket: Duplex,
	payload: Buffer | undefined,
	maxOutput: number,
	signal: AbortSignal,
) {
	const channel = dockerChannel(socket, signal);
	const chunks: Buffer[] = [];
	let rawSize = 0;
	let size = 0;
	let overflow = false;
	const limit = () => {
		overflow = true;
		channel.stop();
	};
	const countRaw = (chunk: Buffer) => {
		rawSize += chunk.length;
		if (rawSize > maxOutput + 128 * 1024) limit();
	};
	socket.on("data", countRaw);
	channel.stdout.on("data", (chunk: Buffer) => {
		size += chunk.length;
		if (size > maxOutput) limit();
		else chunks.push(chunk);
	});
	channel.read();
	try {
		if (payload) {
			for (let at = 0; at < payload.length; at += 64 * 1024) {
				signal.throwIfAborted();
				if (socket.destroyed) throw refused("the setup console closed before the upload finished");
				const chunk = payload.subarray(at, at + 64 * 1024);
				if (!socket.write(chunk)) {
					await Promise.race([
						once(socket, "drain", { signal }),
						channel.closed.then(() => {
							throw refused("the setup console closed before the upload finished");
						}),
					]);
				}
			}
		}
		// The fixed installer exits after `head -c` consumes the declared length.
		await channel.closed;
		signal.throwIfAborted();
		if (overflow || !channel.stdout.readableEnded || !socket.readableEnded)
			throw refused("the binary console stream was incomplete or exceeded its limit");
		return Buffer.concat(chunks, size);
	} finally {
		socket.off("data", countRaw);
		channel.stop();
	}
}

const header = Buffer.from("0:0:755\n0:0:555\n0:0:444\n0:0:444\n");
const suffix = Buffer.from(PI_ENV_LICENSE + PI_ENV_NOTICES);
export function verifyReadback(output: Buffer, binary: Buffer) {
	if (
		output.length !== header.length + binary.length + suffix.length ||
		!output.subarray(0, header.length).equals(header) ||
		digestOf(output.subarray(header.length, header.length + binary.length)) !== digestOf(binary) ||
		!output.subarray(header.length + binary.length).equals(suffix)
	)
		throw refused("the installed pi-env bytes, ownership, permissions or notices did not match the reviewed release");
}

export async function installStockDaemon(
	auth: PortainerAuthConfig,
	environment: number,
	container: string,
	user: string,
	binary: Buffer,
	parentSignal: AbortSignal,
	beforeStart: () => Promise<void>,
	beforeUpload: () => Promise<void>,
) {
	const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(LIMIT)]);
	const route = dockerRoute(environment);
	const id = fullId(container);
	const run = async (phase: "install" | "verify" | "home", input: Buffer | undefined, maxOutput: number) => {
		const body = bootstrapExec(phase, binary.length, user);
		try {
			const create = await dockerRequest(
				auth,
				signal,
				`${route}/containers/${id}/exec`,
				"POST",
				body,
				LIMIT,
				beforeStart,
			);
			if (create.status !== 201) throw refused("the fixed setup command was refused");
			const exec = fullId(field(create.value).Id);
			const inspect = async () => {
				const response = await dockerRequest(auth, signal, `${route}/exec/${exec}/json`);
				if (response.status !== 200) throw refused("the setup process could not be verified");
				const state = field(response.value);
				const p = field(state.ProcessConfig);
				if (
					state.ID !== exec ||
					state.ContainerID !== id ||
					typeof state.Running !== "boolean" ||
					state.OpenStdin !== body.AttachStdin ||
					state.OpenStdout !== true ||
					state.OpenStderr !== true ||
					p.entrypoint !== body.Cmd[0] ||
					p.user !== body.User ||
					p.tty !== false ||
					p.privileged !== false ||
					!Array.isArray(p.arguments) ||
					p.arguments.length !== body.Cmd.length - 1 ||
					!body.Cmd.slice(1).every((arg, i) => (p.arguments as unknown[])[i] === arg)
				)
					throw refused("the setup console process did not match the fixed command");
				return state;
			};
			if ((await inspect()).Running !== false) throw refused("the fixed setup command already started");
			const start = () => upgradeDocker(auth, environment, exec, signal);
			const direct = async () => {
				await beforeStart();
				return start();
			};
			const stream = await (auth.dispatch ? auth.dispatch(start, beforeStart) : direct());
			let output: Buffer;
			try {
				// The upgraded peer cannot receive payload bytes until authority and the started
				// container identity are checked again. The guard still owns source cancellation.
				if (input) await beforeUpload();
				output = await transferConsole(stream, input, maxOutput, signal);
			} finally {
				if (!stream.destroyed) stream.destroy();
			}
			for (let attempt = 0; attempt < 8; attempt++) {
				const end = await inspect();
				if (end.Running === false && end.ExitCode === 0) return output;
				if (end.Running === false && typeof end.ExitCode === "number") break;
				await delay(100, undefined, { signal });
			}
			throw refused("the fixed setup command did not succeed");
		} catch {
			throw refused(
				phase === "home"
					? "the sandbox account could not write /home/sandbox; use tmpfs home or try a prepared local image"
					: "the fixed stock-image console step failed. Check HTTP/1.1 exec support and that the image has /bin/sh, core utilities and a usable sleep command",
			);
		}
	};
	await run("install", binary, 1024);
	verifyReadback(await run("verify", undefined, binary.length + header.length + suffix.length), binary);
	await run("home", undefined, 1024);
}
