import { sendNodeHttp } from "../../shared/outbound-http/transport.server.ts";
import type { PortainerAuthConfig } from "./client.ts";
import {
	daemonArgs,
	field,
	fullId,
	inspectContainer,
	inspectEndpoint,
	inspectEngine,
	PI_ENV,
	portainerInstance,
	refused,
	type Selection,
	type TargetPin,
} from "./machine-policy.ts";
import { dockerRoute, upgradeDocker, verifiedBase } from "./machine-wire.server.ts";

export const CHECK_MS = 4000;

// The only callers below spell every route and method. This isn't the endpoint's arbitrary request surface.
async function readJson(
	auth: PortainerAuthConfig,
	signal: AbortSignal,
	path: string,
	method: "GET" | "POST" = "GET",
	body?: object,
): Promise<unknown> {
	const base = verifiedBase(auth);
	const send = () =>
		sendNodeHttp(
			{
				method,
				url: `${base}${path}`,
				signal,
				allowInsecureTls: false,
				timeoutMs: CHECK_MS,
				headers: {
					"X-API-Key": auth.apiKey.trim(),
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				...(body ? { body: JSON.stringify(body) } : {}),
			},
			{
				accepts: (status) => status === (method === "GET" ? 200 : 201),
				maxBytes: 512 * 1024,
				tooLarge: () => refused("inspection response exceeded its limit"),
				timedOut: () => refused("inspection timed out"),
			},
		);
	try {
		const response = await (auth.dispatch ? auth.dispatch(send) : send());
		return JSON.parse(response.bytes.toString("utf8"));
	} catch {
		throw refused("inspection or exec-create was refused");
	}
}

export async function inspectTarget(
	auth: PortainerAuthConfig,
	revision: string,
	selection: Selection,
	signal: AbortSignal,
): Promise<TargetPin> {
	const id = fullId(selection.container);
	const route = dockerRoute(selection.environment);
	const instance = portainerInstance(await readJson(auth, signal, "/status"));
	const backend = inspectEndpoint(
		await readJson(auth, signal, `/endpoints/${selection.environment}`),
		selection.environment,
	);
	const engine = inspectEngine(await readJson(auth, signal, `${route}/info`));
	const container = inspectContainer(await readJson(auth, signal, `${route}/containers/${id}/json`), id);
	return { selection, revision, instance, backend, engine, ...container };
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
