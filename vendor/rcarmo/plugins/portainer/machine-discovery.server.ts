import { createHash } from "node:crypto";
import type { PortainerAuthConfig } from "./client.ts";
import { dockerRequest, inspectMachineHost } from "./machine-client.server.ts";
import type { SandboxHost } from "./machine-contract.ts";
import {
	assessEndpoint,
	dedicatedWorkload,
	describeEndpointIssue,
	portainerInstance,
	refused,
	WORKLOAD_LABEL,
} from "./machine-policy.ts";
import { dockerRoute } from "./machine-wire.server.ts";

const MAX_CHOICES = 60;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function label(value: unknown, key: string): string {
	return typeof value === "string" && !value.includes(key.trim())
		? value
				.replace(/[\p{Cc}\p{Cf}]/gu, " ")
				.trim()
				.slice(0, 120)
		: "";
}

async function inventory(auth: PortainerAuthConfig, signal: AbortSignal, path: string): Promise<unknown[]> {
	const { status, value } = await dockerRequest(auth, signal, path);
	if (status !== 200 || !Array.isArray(value)) throw refused("the selected source did not return Docker inventory");
	return value;
}

function machineHostChoice(target: Pick<SandboxHost, "instance" | "backend">, revision: string, environment: number) {
	return createHash("sha256")
		.update(JSON.stringify([revision, environment, target.instance, target.backend]))
		.digest("hex");
}

export async function listMachineHosts(auth: PortainerAuthConfig, revision: string, signal: AbortSignal) {
	const status = await dockerRequest(auth, signal, "/status");
	if (status.status !== 200) throw refused("the selected Portainer instance could not be verified");
	const instance = portainerInstance(status.value);
	const rows = await inventory(auth, signal, `/endpoints?excludeSnapshots=true&limit=${MAX_CHOICES + 1}`);
	const seen = new Set<number>();
	const items = rows.slice(0, MAX_CHOICES).flatMap((raw) => {
		const entry = record(raw);
		const id = entry.Id;
		if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > 2147483647 || seen.has(id)) return [];
		seen.add(id);
		const { issues, backend } = assessEndpoint(entry, id);
		const name = label(entry.Name, auth.apiKey);
		return [
			{
				id,
				name,
				...(backend === undefined
					? { issue: describeEndpointIssue(issues[0]!) }
					: { choice: machineHostChoice({ instance, backend }, revision, id) }),
			},
		];
	});
	return { items, limited: rows.length > MAX_CHOICES };
}

/** A continuity check, not an authorisation token. Never expose the backend URL or revision. */
export function machineDiscoveryPin(host: SandboxHost, revision: string, environment: number) {
	return createHash("sha256")
		.update(JSON.stringify([revision, environment, host.instance, host.backend, host.engine]))
		.digest("hex");
}

export async function bindMachineHost(
	auth: PortainerAuthConfig,
	revision: string,
	environment: number,
	choice: string,
	signal: AbortSignal,
) {
	const host = await inspectMachineHost(auth, environment, signal, (target) => {
		if (machineHostChoice(target, revision, environment) !== choice)
			throw refused("the saved source or Docker host changed. Refresh Docker hosts and select the host again");
	});
	return { pin: machineDiscoveryPin(host, revision, environment) };
}

export async function listMachineTargets(
	auth: PortainerAuthConfig,
	revision: string,
	environment: number,
	mode: "sandbox" | "enrol",
	choice: string,
	enginePin: string,
	signal: AbortSignal,
) {
	const host = () => bindMachineHost(auth, revision, environment, choice, signal);
	const { pin } = await host();
	if (pin !== enginePin)
		throw refused("the selected Docker Engine changed. Refresh Docker hosts and select the host again");
	const route = dockerRoute(environment);
	const filters = encodeURIComponent(JSON.stringify({ status: ["running"], label: [WORKLOAD_LABEL] }));
	const rows = await inventory(
		auth,
		signal,
		mode === "sandbox" ? `${route}/images/json?all=0` : `${route}/containers/json?all=0&filters=${filters}`,
	);
	if ((await host()).pin !== pin) throw refused("the selected Docker host changed while reading its inventory");
	const results = new Map<string, string>();
	for (const raw of rows) {
		const row = record(raw);
		const id = typeof row.Id === "string" ? row.Id : "";
		if (mode === "sandbox") {
			if (!IMAGE_ID.test(id)) continue;
			const tags = Array.isArray(row.RepoTags) ? row.RepoTags : [];
			const tag = tags
				.filter(
					(value): value is string =>
						typeof value === "string" && TAG.test(value) && !value.includes(auth.apiKey.trim()),
				)
				.sort()[0];
			results.set(id, tag || "");
		} else {
			const labels = record(row.Labels);
			const networks = record(record(row.NetworkSettings).Networks);
			if (
				!CONTAINER_ID.test(id) ||
				row.State !== "running" ||
				!dedicatedWorkload(labels) ||
				Object.keys(networks).some((network) => network !== "none") ||
				(Array.isArray(row.Mounts) && row.Mounts.length > 0) ||
				(Array.isArray(row.Ports) && row.Ports.some((port) => typeof record(port).PublicPort === "number"))
			)
				continue;
			const name = Array.isArray(row.Names) ? row.Names[0] : undefined;
			results.set(id, label(name, auth.apiKey).replace(/^\//, ""));
		}
	}
	const items = Array.from(results, ([id, name]) => ({ id, name })).sort(
		(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
	);
	return { items: items.slice(0, MAX_CHOICES), limited: items.length > MAX_CHOICES, pin };
}
