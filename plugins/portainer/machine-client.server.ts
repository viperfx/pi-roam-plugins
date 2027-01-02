import { sendNodeHttp } from "../../shared/outbound-http/transport.server.ts";
import type { PortainerAuthConfig } from "./client.ts";
import {
	type ContainerProfile,
	daemonArgs,
	field,
	fullId,
	inspectContainer,
	inspectEndpoint,
	inspectEngine,
	MachineConnectionError,
	machineConnectionFailure,
	PI_ENV,
	portainerInstance,
	refused,
	type Selection,
	sameTarget,
	type TargetPin,
} from "./machine-policy.ts";
import { dockerRoute, upgradeDocker, verifiedBase } from "./machine-wire.server.ts";

export const CHECK_MS = 4000;

/** A refused Docker/Portainer operation, carrying only the HTTP status. Bodies never surface. */
export class DockerHttpError extends Error {
	readonly status: number;
	constructor(status: number) {
		super(`Portainer container Machine: Docker operation refused with HTTP ${status}`);
		this.status = status;
	}
}

// The only callers below spell every route and method. This isn't the endpoint's arbitrary request surface.
export async function dockerRequest(
	auth: PortainerAuthConfig,
	signal: AbortSignal,
	path: string,
	method: "GET" | "POST" | "DELETE" = "GET",
	body?: object,
	timeoutMs: number = CHECK_MS,
	beforeStart?: () => Promise<void>,
): Promise<{ status: number; value: unknown }> {
	const base = verifiedBase(auth);
	const send = () =>
		sendNodeHttp(
			{
				method,
				url: `${base}${path}`,
				signal,
				allowInsecureTls: false,
				timeoutMs,
				headers: {
					"X-API-Key": auth.apiKey.trim(),
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				...(body ? { body: JSON.stringify(body) } : {}),
			},
			{
				accepts: () => true,
				maxBytes: 512 * 1024,
				tooLarge: () => refused("inspection response exceeded its limit"),
				timedOut: () => refused("inspection timed out"),
			},
		).catch((error: unknown) => {
			signal.throwIfAborted();
			throw machineConnectionFailure(error);
		});
	const direct = async () => {
		await beforeStart?.();
		return send();
	};
	const response = await (auth.dispatch ? auth.dispatch(send, beforeStart) : direct());
	let value: unknown = null;
	if (response.bytes.length) {
		try {
			value = JSON.parse(response.bytes.toString("utf8"));
		} catch {
			value = null;
		}
	}
	return { status: response.status, value };
}

async function readJson(
	auth: PortainerAuthConfig,
	signal: AbortSignal,
	path: string,
	method: "GET" | "POST" = "GET",
	body?: object,
): Promise<unknown> {
	try {
		const { status, value } = await dockerRequest(auth, signal, path, method, body);
		if (status !== (method === "GET" ? 200 : 201)) throw new DockerHttpError(status);
		return value;
	} catch (error) {
		if (error instanceof MachineConnectionError) throw error;
		throw refused("inspection or exec-create was refused");
	}
}

export async function inspectMachineHost(
	auth: PortainerAuthConfig,
	environment: number,
	signal: AbortSignal,
	checkEndpoint?: (target: { instance: string; backend: string }) => void,
) {
	const route = dockerRoute(environment);
	const instance = portainerInstance(await readJson(auth, signal, "/status"));
	const backend = inspectEndpoint(await readJson(auth, signal, `/endpoints/${environment}`), environment);
	checkEndpoint?.({ instance, backend });
	const info = await readJson(auth, signal, `${route}/info`);
	const engine = inspectEngine(info);
	return { instance, backend, engine, architecture: field(info).Architecture };
}

export async function inspectTarget(
	auth: PortainerAuthConfig,
	revision: string,
	selection: Selection,
	signal: AbortSignal,
	profile?: ContainerProfile,
	checkHost?: (host: Awaited<ReturnType<typeof inspectMachineHost>>) => void,
): Promise<TargetPin> {
	const id = fullId(selection.container);
	const route = dockerRoute(selection.environment);
	const host = await inspectMachineHost(auth, selection.environment, signal);
	checkHost?.(host);
	const container = inspectContainer(await readJson(auth, signal, `${route}/containers/${id}/json`), id, profile);
	return { selection, revision, instance: host.instance, backend: host.backend, engine: host.engine, ...container };
}

/** Verify the exact enrolled identity, including its original Docker start, even after an orderly stop. */
export async function inspectRemovalTarget(
	auth: PortainerAuthConfig,
	pin: TargetPin,
	revision: string,
	signal: AbortSignal,
	profile?: ContainerProfile,
): Promise<"running" | "exited"> {
	const drift = () => refused("the reviewed container or its source connection changed");
	if (revision !== pin.revision) throw drift();
	const { selection } = pin;
	const host = await inspectMachineHost(auth, selection.environment, signal, ({ instance, backend }) => {
		if (instance !== pin.instance || backend !== pin.backend) throw drift();
	});
	if (host.engine !== pin.engine) throw drift();
	const id = fullId(selection.container);
	const value = await readJson(auth, signal, `${dockerRoute(selection.environment)}/containers/${id}/json`);
	const state = field(field(value).State).Status;
	if (state !== "running" && state !== "exited") throw refused("the reviewed container is not running or stopped");
	const checked = inspectContainer(value, id, profile, state);
	if (!sameTarget(pin, { selection, revision, ...host, ...checked })) throw drift();
	return state;
}

export async function createExec(auth: PortainerAuthConfig, pin: TargetPin, token: string, signal: AbortSignal) {
	const { selection } = pin;
	const route = dockerRoute(selection.environment);
	const result = await readJson(
		auth,
		signal,
		`${route}/containers/${fullId(selection.container)}/exec`,
		"POST",
		daemonArgs(token, pin.user),
	);
	return fullId(field(result).Id);
}

export async function inspectExec(
	auth: PortainerAuthConfig,
	pin: TargetPin,
	exec: string,
	token: string,
	signal: AbortSignal,
) {
	const route = dockerRoute(pin.selection.environment);
	const result = field(await readJson(auth, signal, `${route}/exec/${fullId(exec)}/json`));
	const process = field(result.ProcessConfig);
	const args = process.arguments;
	if (
		result.ID !== exec ||
		result.ContainerID !== pin.selection.container ||
		result.Running !== false ||
		result.OpenStdin !== true ||
		result.OpenStdout !== true ||
		result.OpenStderr !== true ||
		process.tty !== false ||
		process.entrypoint !== PI_ENV ||
		process.user !== pin.user ||
		process.privileged !== false ||
		!Array.isArray(args) ||
		args.length !== 3 ||
		args[0] !== "serve" ||
		args[1] !== "--token" ||
		args[2] !== token
	)
		throw refused("the exec ID or its inspected process does not match the fixed operation");
}

export function startExec(auth: PortainerAuthConfig, pin: TargetPin, exec: string, signal: AbortSignal) {
	const start = () => upgradeDocker(auth, pin.selection.environment, exec, signal);
	return auth.dispatch ? auth.dispatch(start) : start();
}
