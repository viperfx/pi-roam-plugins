// Docker operations for provisioned sandboxes, through the same verified Portainer route as
// container Machine enrolment. Every route and body is spelled here; the API key stays on the
// server and upstream response bodies never surface in errors, state or logs.

import type { PortainerAuthConfig } from "./client.ts";
import { dockerRequest } from "./machine-client.server.ts";
import type { SandboxHost } from "./machine-contract.ts";
import {
	assessEndpoint,
	describeEndpointIssue,
	field,
	fullId,
	inspectContainer,
	inspectEndpoint,
	inspectEngine,
	portainerInstance,
	refused,
} from "./machine-policy.ts";
import { dockerRoute } from "./machine-wire.server.ts";
import {
	imageProblems,
	matchesCreatedMachine,
	piEnvProbeArgs,
	type SandboxPlan,
	sandboxCreateBody,
	storageWarnings,
} from "./sandbox-policy.ts";

export interface SandboxPreflight extends SandboxHost {
	imageId: string;
	problems: string[];
	warnings: string[];
}

const OP_MS = 20000;

/** Read-only checks before anything is created: deployment, engine and image, with fixes. */
export async function preflightSandbox(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	signal: AbortSignal,
	image = plan.request.image,
): Promise<SandboxPreflight> {
	const { environment, storage } = plan.request;
	const route = dockerRoute(environment);
	const problems: string[] = [];
	const warnings: string[] = [];
	let instance = "";
	let engine = "";
	let backend = "";
	let imageId = "";

	const status = await dockerRequest(auth, signal, "/status");
	if (status.status !== 200)
		problems.push("Portainer did not answer its status check. Check the saved connection and API key.");
	else {
		try {
			instance = portainerInstance(status.value);
		} catch {
			problems.push("Portainer did not identify itself. Check the saved connection points at Portainer's API.");
		}
	}

	const endpoint = await dockerRequest(auth, signal, `/endpoints/${environment}`);
	if (endpoint.status !== 200)
		problems.push(
			`Portainer has no environment ${environment} visible to this API key. Check the environment ID in Portainer and the key's access.`,
		);
	else {
		const assessment = assessEndpoint(endpoint.value, environment);
		problems.push(...assessment.issues.map(describeEndpointIssue));
		backend = assessment.backend ?? "";
	}

	const info = await dockerRequest(auth, signal, `${route}/info`);
	let architecture: unknown;
	if (info.status !== 200)
		problems.push("The Docker host did not answer through Portainer. Check the environment is online.");
	else {
		try {
			engine = inspectEngine(info.value);
		} catch {
			problems.push("The Docker host is not a Linux Docker Engine.");
		}
		const record = field(info.value);
		architecture = record.Architecture;
		warnings.push(...storageWarnings(record.Driver, storage));
		if (typeof record.NCPU === "number" && record.NCPU < 1) problems.push("The Docker host reports no CPUs.");
	}

	const inspected = await dockerRequest(auth, signal, `${route}/images/${image}/json`);
	if (inspected.status === 404)
		problems.push(
			`Image ${image} is not on this Docker host. Sandbox Review never pulls images. Use a prepared local image or choose stock bootstrap in the Make form. The image must contain pi-env at /usr/local/libexec/pi-env and a sleep command.`,
		);
	else if (inspected.status !== 200)
		problems.push("Portainer could not inspect the image. Check the reference and the API key's access.");
	else {
		problems.push(...imageProblems(inspected.value, architecture, plan.profile.tmpfs));
		const id = (inspected.value as { Id?: unknown } | null)?.Id;
		if (typeof id === "string") imageId = id;
	}

	return { instance, engine, backend, imageId, problems, warnings };
}

export function sameSandboxHost(a: SandboxHost, b: SandboxHost): boolean {
	return a.instance === b.instance && a.backend === b.backend && a.engine === b.engine;
}

/** Portainer routes by a mutable environment ID. Verify where it routes before acting. */
export async function verifySandboxHost(
	auth: PortainerAuthConfig,
	environment: number,
	host: SandboxHost,
	signal: AbortSignal,
): Promise<void> {
	const status = await dockerRequest(auth, signal, "/status");
	if (status.status !== 200 || portainerInstance(status.value) !== host.instance)
		throw refused("the sandbox's Portainer instance changed or could not be verified");
	const endpoint = await dockerRequest(auth, signal, `/endpoints/${environment}`);
	if (endpoint.status !== 200 || inspectEndpoint(endpoint.value, environment) !== host.backend)
		throw refused("the sandbox's Docker environment changed or could not be verified");
	const info = await dockerRequest(auth, signal, `${dockerRoute(environment)}/info`);
	if (info.status !== 200 || inspectEngine(info.value) !== host.engine)
		throw refused("the sandbox's Docker Engine changed or could not be verified");
}

export async function probePiEnv(
	auth: PortainerAuthConfig,
	environment: number,
	container: string,
	user: string,
	signal: AbortSignal,
	beforeStart?: () => Promise<void>,
): Promise<void> {
	const route = dockerRoute(environment);
	const created = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${container}/exec`,
		"POST",
		piEnvProbeArgs(user),
		OP_MS,
		beforeStart,
	);
	if (created.status !== 201) throw refused("the sandbox image could not run pi-env");
	const exec = fullId(field(created.value).Id);
	const started = await dockerRequest(
		auth,
		signal,
		`${route}/exec/${exec}/start`,
		"POST",
		{ Detach: true, Tty: false },
		OP_MS,
		beforeStart,
	);
	if (started.status !== 200 && started.status !== 204) throw refused("the sandbox image could not run pi-env");
	for (let attempt = 0; attempt < 20; attempt++) {
		const inspected = await dockerRequest(auth, signal, `${route}/exec/${exec}/json`);
		if (inspected.status !== 200) throw refused("the sandbox image could not run pi-env");
		const result = field(inspected.value);
		if (result.Running === false) {
			if (result.ExitCode === 0 && result.ContainerID === container) return;
			throw refused(
				"the sandbox image does not provide a working pi-env at /usr/local/libexec/pi-env for the sandbox account. Build the image with the upstream Linux pi-env binary there, root-owned and executable by the sandbox user.",
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
		signal.throwIfAborted();
	}
	throw refused("pi-env in the sandbox image did not answer");
}

// These API responses reject the create request without creating a new container. A lost
// response, bad ID or server error is ambiguous and must leave the provisioning record pending.
export class SandboxCreateRejected extends Error {}

/** Returns only the full ID received from Docker's successful create response. */
export async function createSandbox(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	imageId: string,
	signal: AbortSignal,
	stockEnv?: readonly string[],
	beforeStart?: () => Promise<void>,
): Promise<string> {
	const route = dockerRoute(plan.request.environment);
	const created = await dockerRequest(
		auth,
		signal,
		`${route}/containers/create?name=${encodeURIComponent(plan.name)}`,
		"POST",
		sandboxCreateBody(plan, imageId, stockEnv),
		OP_MS,
		beforeStart,
	);
	if (created.status === 409)
		throw new SandboxCreateRejected(
			refused(
				`a container named ${plan.name} already exists on this Docker host. Pi Roam never adopts or deletes a container it did not create; remove it in Portainer if it is yours, then review again.`,
			).message,
		);
	if (created.status === 400 && plan.request.storage === "layer")
		throw new SandboxCreateRejected(
			refused(
				"Docker refused the sandbox. This host may not support writable-layer storage quotas (overlay2 needs xfs with pquota). Choose tmpfs storage, or set up quota support on the Docker host.",
			).message,
		);
	if (created.status === 400)
		throw new SandboxCreateRejected(refused("Docker rejected the sandbox create request (HTTP 400)").message);
	if (created.status !== 201) throw refused(`Docker did not confirm sandbox creation (HTTP ${created.status})`);
	return fullId(field(created.value).Id);
}

/** Verify the originally created stock container before it can run any inherited startup code. */
export async function inspectUnstartedStock(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	imageId: string,
	container: string,
	signal: AbortSignal,
) {
	const route = dockerRoute(plan.request.environment);
	const response = await dockerRequest(auth, signal, `${route}/containers/${fullId(container)}/json`);
	if (response.status !== 200 || !plan.profile.bootstrap)
		throw refused("the stopped stock sandbox could not be verified before start");
	const checked = inspectContainer(response.value, container, plan.profile, "created");
	if (checked.workload !== plan.workload || checked.image !== imageId || checked.user !== plan.request.user)
		throw refused("the stopped stock sandbox does not match the reviewed create request");
}

/** Starts and verifies the recorded container. The registry owns rollback on failure. */
export async function startSandbox(
	auth: PortainerAuthConfig,
	plan: SandboxPlan,
	host: SandboxHost,
	imageId: string,
	container: string,
	signal: AbortSignal,
	beforeStart?: () => Promise<void>,
): Promise<ReturnType<typeof inspectContainer>> {
	const { environment } = plan.request;
	const route = dockerRoute(environment);
	await verifySandboxHost(auth, environment, host, signal);
	const started = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${container}/start`,
		"POST",
		undefined,
		OP_MS,
		beforeStart,
	);
	if (started.status !== 204 && started.status !== 304)
		throw refused(
			"the sandbox container did not start. Check the image provides a sleep command and, for Docker support, an entrypoint that starts the inner Docker daemon.",
		);
	const inspected = await dockerRequest(auth, signal, `${route}/containers/${container}/json`);
	if (inspected.status !== 200) throw refused("the sandbox container could not be inspected after starting");
	const verified = inspectContainer(inspected.value, container, plan.profile);
	if (verified.workload !== plan.workload || verified.image !== imageId || verified.user !== plan.request.user)
		throw refused("the created sandbox does not match the reviewed plan");
	return verified;
}

/** Roll back only a container whose full ID was returned to this in-flight Make. */
export async function rollbackCreatedMachine(
	auth: PortainerAuthConfig,
	environment: number,
	record: { host: SandboxHost; container: string; workload: string; ownerHash: string },
	signal: AbortSignal,
): Promise<void> {
	const route = dockerRoute(environment);
	const id = fullId(record.container);
	const verify = () => verifySandboxHost(auth, environment, record.host, signal);
	const inspect = async () => {
		await verify();
		const found = await dockerRequest(auth, signal, `${route}/containers/${id}/json`);
		if (found.status !== 200 || !matchesCreatedMachine(found.value, record))
			throw refused("the in-flight container could not be verified for rollback; it was left for inspection");
		await verify();
	};
	await inspect();
	const stopped = await dockerRequest(auth, signal, `${route}/containers/${id}/stop?t=5`, "POST", undefined, OP_MS);
	if (stopped.status !== 204 && stopped.status !== 304)
		throw refused(`the in-flight container stop was not confirmed (HTTP ${stopped.status})`);
	await inspect();
	const removed = await dockerRequest(
		auth,
		signal,
		`${route}/containers/${id}?force=1&v=1`,
		"DELETE",
		undefined,
		OP_MS,
	);
	if (removed.status !== 204)
		throw refused(`the in-flight container deletion was not confirmed (HTTP ${removed.status})`);
	await verify();
}
