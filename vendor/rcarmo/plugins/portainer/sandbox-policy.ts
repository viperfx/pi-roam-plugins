// Provisioned sandbox Machines: a person picks a Portainer source, a Docker environment and an
// owner-reviewed image that already contains pi-env; Pi Roam creates a disposable container that
// meets the container Machine profile and enrols it. Detaching a Machine never deletes the container.
//
// Limit approach mirrors rcarmo/kintsugi (MIT, itself a fork of lucasmeijer/AgentsInTheCloud):
// swap capped at RAM (no extra swap), CPU/PID ceilings, a sized managed disk, and Docker
// support as an explicit per-workspace opt-in with a confirm step. No kintsugi code is copied;
// the values below are scaled down for a single disposable sandbox. Kintsugi's managed disk is
// an ext4 image file, which Portainer's API cannot create, so storage here is either a capped
// tmpfs home on a read-only rootfs (works everywhere, counts toward RAM) or a writable layer
// capped with storage_opt where the host supports quotas (overlay2 on xfs with pquota, btrfs,
// zfs). A sandbox is never silently unlimited: if the chosen cap cannot be applied and verified
// on inspect, enrolment fails closed.

import { createHash } from "node:crypto";
import type { STOCK_BOOTSTRAP } from "./machine-contract.ts";
import type { LegacySandboxRecord, MachineProfile } from "./machine-data.server.ts";
import { PI_ENV, refused, WORKLOAD_LABEL } from "./machine-policy.ts";

export const MACHINE_OWNER_LABEL = "dev.pi-roam.machine.owner";
const SANDBOX_LABEL = "dev.pi-roam.sandbox";
const SANDBOX_OWNER_LABEL = "dev.pi-roam.sandbox.owner";
const SANDBOX_EXPIRES_LABEL = "dev.pi-roam.sandbox.expires";
const SANDBOX_PRESET_LABEL = "dev.pi-roam.sandbox.preset";
const SANDBOX_DOCKER_LABEL = "dev.pi-roam.sandbox.docker";
export const SANDBOX_HOME = "/home/sandbox";
export const BOOTSTRAP_DIR = "/usr/local/libexec";
export const BOOTSTRAP_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/nix/var/nix/profiles/default/bin";
export const BOOTSTRAP_TMPFS = "rw,exec,nosuid,nodev,size=20971520,uid=0,gid=0,mode=755";
const BOOTSTRAP_ENV = [`PATH=${BOOTSTRAP_PATH}`, `HOME=${SANDBOX_HOME}`] as const;
export const DOCKER_CONFIRM = "enable-privileged-docker";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export type SandboxPreset = "small" | "medium" | "large";
export type SandboxNetwork = "none" | "egress";
export type SandboxStorage = "tmpfs" | "layer";

export interface SandboxLimits {
	cpus: number;
	memory: number;
	pids: number;
	/** Home tmpfs cap (tmpfs storage) in bytes. */
	homeBytes: number;
	tmpBytes: number;
	/** Writable-layer cap (layer storage) and inner Docker store cap, in bytes. */
	diskBytes: number;
	logMaxSize: string;
	logMaxFile: string;
}

export const SANDBOX_PRESETS: Record<SandboxPreset, SandboxLimits> = {
	small: {
		cpus: 1,
		memory: 2 * GiB,
		pids: 512,
		homeBytes: 512 * MiB,
		tmpBytes: 256 * MiB,
		diskBytes: 2 * GiB,
		logMaxSize: "5m",
		logMaxFile: "2",
	},
	medium: {
		cpus: 2,
		memory: 4 * GiB,
		pids: 1024,
		homeBytes: 1 * GiB,
		tmpBytes: 512 * MiB,
		diskBytes: 4 * GiB,
		logMaxSize: "10m",
		logMaxFile: "3",
	},
	large: {
		cpus: 4,
		memory: 8 * GiB,
		pids: 2048,
		homeBytes: 2 * GiB,
		tmpBytes: 1 * GiB,
		diskBytes: 8 * GiB,
		logMaxSize: "10m",
		logMaxFile: "3",
	},
};

export interface SandboxRequest {
	environment: number;
	image: string;
	preset: SandboxPreset;
	network: SandboxNetwork;
	storage: SandboxStorage;
	/** Privileged Docker-in-Docker. People-only, per sandbox, never a default. */
	docker: boolean;
	/** Must equal DOCKER_CONFIRM when docker is true (mirrors kintsugi's confirm step). */
	dockerConfirm?: string;
	/** Numeric non-root UID:GID the sandbox runs as. */
	user: string;
}

export interface SandboxPlan {
	request: SandboxRequest;
	limits: SandboxLimits;
	workload: string;
	name: string;
	ownerHash: string;
	labels: Record<string, string>;
	profile: MachineProfile;
	warnings: string[];
}

const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/;
const USER = /^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/;
const WORKLOAD = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Binds a sandbox container to the source Thing and workspace that created it, without naming either. */
export function sandboxOwnerHash(source: string, workspace: string): string {
	return createHash("sha256").update(`rcarmo.portainer.sandbox:${source}:${workspace}`).digest("hex").slice(0, 16);
}

export function validateSandboxRequest(request: SandboxRequest): SandboxRequest {
	if (!Number.isInteger(request.environment) || request.environment < 1 || request.environment > 2147483647)
		throw refused("a valid Docker environment ID is required");
	if (typeof request.image !== "string" || !IMAGE_REF.test(request.image) || request.image.includes(".."))
		throw refused("an image reference like name:tag or name@sha256:… is required");
	if (!Object.hasOwn(SANDBOX_PRESETS, request.preset)) throw refused("choose a small, medium or large sandbox");
	if (request.network !== "none" && request.network !== "egress")
		throw refused("sandbox network must be none or explicitly opted-in egress");
	if (request.storage !== "tmpfs" && request.storage !== "layer")
		throw refused("sandbox storage must be a capped tmpfs home or a quota-capped writable layer");
	if (
		typeof request.user !== "string" ||
		request.user.trim() !== request.user ||
		!USER.test(request.user) ||
		request.user.split(":").some((id) => Number(id) >= 4294967295)
	)
		throw refused("a numeric, non-root UID and GID are required");
	if (request.docker && request.dockerConfirm !== DOCKER_CONFIRM)
		throw refused("Docker support is privileged: confirm enabling privileged Docker for this sandbox");
	if (!request.docker && request.dockerConfirm !== undefined && request.dockerConfirm !== "")
		throw refused("Docker confirmation was given but Docker support is off");
	return request;
}

type SandboxIdentity = { workload: string; ownerHash: string; bootstrap?: typeof STOCK_BOOTSTRAP };

export function planSandbox(request: SandboxRequest, identity: SandboxIdentity): SandboxPlan {
	validateSandboxRequest(request);
	if (identity.bootstrap && request.docker)
		throw refused("stock bootstrap does not support privileged Docker; use a prepared Docker-in-Docker image");
	if (!WORKLOAD.test(identity.workload)) throw refused("a workload UUID is required");
	if (!/^[a-f0-9]{16}$/.test(identity.ownerHash)) throw refused("a sandbox owner binding is required");
	const limits = SANDBOX_PRESETS[request.preset];
	const labels = { [WORKLOAD_LABEL]: identity.workload, [MACHINE_OWNER_LABEL]: identity.ownerHash };
	const tmpfs: Record<string, string> = {};
	if (request.storage === "tmpfs") {
		tmpfs[SANDBOX_HOME] = tmpfsOption(limits.homeBytes, request.user, true);
		tmpfs["/tmp"] = tmpfsOption(limits.tmpBytes, request.user, false);
		if (request.docker) {
			tmpfs["/var/lib/docker"] = tmpfsOption(limits.diskBytes, request.user, true);
			tmpfs["/run"] = tmpfsOption(256 * MiB, request.user, false);
		}
	}
	if (identity.bootstrap) tmpfs[BOOTSTRAP_DIR] = BOOTSTRAP_TMPFS;
	const profile: MachineProfile = {
		...(identity.bootstrap ? { bootstrap: { env: [...BOOTSTRAP_ENV], cwd: SANDBOX_HOME } } : {}),
		network: request.network === "egress" ? "bridge" : "none",
		privileged: request.docker,
		readonlyRootfs: request.storage === "tmpfs",
		tmpfs,
		...(request.storage === "layer" ? { storageOptSize: `${limits.diskBytes}` } : {}),
		limits: {
			memory: limits.memory,
			memorySwap: limits.memory,
			nanoCpus: Math.round(limits.cpus * 1e9),
			pids: limits.pids,
			logMaxSize: limits.logMaxSize,
			logMaxFile: limits.logMaxFile,
		},
		labels,
		cmd: ["sleep", "infinity"],
	};
	const warnings: string[] = [];
	if (request.network === "egress")
		warnings.push(
			"Egress is on: the sandbox can reach the network through Docker's default bridge. No ports are published, but anything in the sandbox can connect out.",
		);
	if (request.docker)
		warnings.push(
			"Docker support runs this sandbox privileged. Privileged largely negates container isolation: treat anything with Work access to this Machine as able to affect the Docker host. Inner containers share this sandbox's CPU, RAM, PID and disk caps.",
		);
	if (request.storage === "tmpfs")
		warnings.push(
			`Storage is a read-only root filesystem with a ${formatBytes(limits.homeBytes)} tmpfs home. Tmpfs counts toward the ${formatBytes(limits.memory)} RAM cap, and everything in the sandbox is lost when it is deleted.`,
		);
	else
		warnings.push(
			`Storage is the writable container layer capped at ${formatBytes(limits.diskBytes)} with storage_opt. That needs a quota-capable Docker storage driver (overlay2 on xfs with pquota, btrfs or zfs); if the host cannot apply it, Pi Roam refuses to enrol the sandbox.`,
		);
	return {
		request,
		limits,
		workload: identity.workload,
		name: `pi-roam-machine-${identity.workload.slice(0, 8)}`,
		ownerHash: identity.ownerHash,
		labels,
		profile,
		warnings,
	};
}

export function formatBytes(bytes: number): string {
	if (bytes % GiB === 0) return `${bytes / GiB} GiB`;
	if (bytes % MiB === 0) return `${bytes / MiB} MiB`;
	return `${bytes} bytes`;
}

function tmpfsOption(bytes: number, user: string, exec: boolean): string {
	const [uid, gid] = user.split(":");
	return `rw,${exec ? "exec" : "noexec"},nosuid,nodev,size=${bytes},uid=${uid},gid=${gid},mode=700`;
}

/**
 * The exact Docker create body. Nothing here is caller-controlled beyond the validated
 * request: no host mounts, no Docker socket, no devices, no published ports, no added
 * capabilities and no environment secrets can be expressed.
 */
export function sandboxCreateBody(
	plan: SandboxPlan,
	imageId: string,
	stockEnv: readonly string[] = [],
): Record<string, unknown> {
	const { request, limits } = plan;
	const { tmpfs } = plan.profile;
	return {
		Image: imageId,
		User: request.user,
		WorkingDir: SANDBOX_HOME,
		Env: plan.profile.bootstrap ? [...stockEnv, ...BOOTSTRAP_ENV] : [`HOME=${SANDBOX_HOME}`],
		...(plan.profile.bootstrap ? { Entrypoint: [""], Healthcheck: { Test: ["NONE"] } } : {}),
		Cmd: ["sleep", "infinity"],
		Labels: { ...plan.labels },
		HostConfig: {
			NetworkMode: request.network === "egress" ? "bridge" : "none",
			Privileged: request.docker,
			PublishAllPorts: false,
			PortBindings: {},
			...(request.docker ? {} : { CapDrop: ["ALL"] }),
			CapAdd: [],
			...(request.docker ? {} : { SecurityOpt: ["no-new-privileges"] }),
			ReadonlyRootfs: request.storage === "tmpfs",
			...(Object.keys(tmpfs).length ? { Tmpfs: tmpfs } : {}),
			...(request.storage === "layer" ? { StorageOpt: { size: `${limits.diskBytes}` } } : {}),
			Memory: limits.memory,
			MemorySwap: limits.memory,
			NanoCpus: Math.round(limits.cpus * 1e9),
			PidsLimit: limits.pids,
			OomKillDisable: false,
			Ulimits: [{ Name: "nofile", Soft: 4096, Hard: 8192 }],
			LogConfig: { Type: "json-file", Config: { "max-size": limits.logMaxSize, "max-file": limits.logMaxFile } },
			RestartPolicy: { Name: "no", MaximumRetryCount: 0 },
			PidMode: "",
			IpcMode: "private",
			UsernsMode: "",
			UTSMode: "",
			CgroupnsMode: "private",
			Runtime: "runc",
		},
	};
}

/**
 * The same sandbox as a reviewable Compose file. Provisioning uses the Docker create API
 * through Portainer rather than a Portainer stack: a stack would store this file (and any
 * environment values) in Portainer and bind by name, while create returns the immutable
 * container ID the Machine pins to. The Compose rendering is the audit copy a person can
 * read before making the Machine; it is never accepted back as input.
 */
export function sandboxCompose(plan: SandboxPlan, imageId: string): string {
	const { request, limits } = plan;
	const lines = [
		"# Generated by rcarmo.portainer for review. Provisioning uses the Docker create API,",
		"# not a Portainer stack, so the Machine binds to the immutable container ID.",
		"services:",
		"  sandbox:",
		`    image: ${imageId}`,
		`    container_name: ${plan.name}`,
		`    user: "${request.user}"`,
		`    working_dir: ${SANDBOX_HOME}`,
		"    environment:",
		`      HOME: ${SANDBOX_HOME}`,
		'    command: ["sleep", "infinity"]',
		"    labels:",
		...Object.entries(plan.labels).map(([label, value]) => `      ${label}: "${value}"`),
		`    network_mode: ${request.network === "egress" ? "bridge" : "none"}`,
		...(request.docker ? ["    privileged: true"] : []),
		...(request.docker ? [] : ["    cap_drop: [ALL]"]),
		...(request.docker ? [] : ["    security_opt: [no-new-privileges]"]),
		`    read_only: ${request.storage === "tmpfs"}`,
	];
	if (request.storage === "tmpfs") {
		lines.push("    tmpfs:", ...Object.entries(plan.profile.tmpfs).map(([path, opts]) => `      - ${path}:${opts}`));
	} else {
		lines.push("    storage_opt:", `      size: "${limits.diskBytes}"`);
	}
	lines.push(
		"    deploy:",
		"      resources:",
		"        limits:",
		`          cpus: "${limits.cpus}"`,
		`          memory: ${limits.memory}`,
		`          pids: ${limits.pids}`,
		`    memswap_limit: ${limits.memory}`,
		"    ulimits:",
		"      nofile: { soft: 4096, hard: 8192 }",
		"    logging:",
		"      driver: json-file",
		"      options:",
		`        max-size: "${limits.logMaxSize}"`,
		`        max-file: "${limits.logMaxFile}"`,
		'    restart: "no"',
	);
	return `${lines.join("\n")}\n`;
}

/** Fixed probe proving the image carries an executable pi-env for the sandbox account. */
export function piEnvProbeArgs(user: string) {
	if (!USER.test(user)) throw refused("a numeric, non-root UID and GID are required");
	return {
		AttachStdin: false,
		AttachStdout: true,
		AttachStderr: true,
		Privileged: false,
		Tty: false,
		User: user,
		Cmd: [PI_ENV, "paths", "--json"],
	};
}

/** Legacy verification still checks the exact labels and restrictions used by the old creator. */
export function legacySandboxProfile(record: LegacySandboxRecord): MachineProfile {
	const { environment, image, preset, network, storage, user, docker, workload, ownerHash, bootstrap } = record;
	const { profile } = planSandbox(
		{
			environment,
			image,
			preset,
			network,
			storage,
			user,
			docker,
			...(docker ? { dockerConfirm: DOCKER_CONFIRM } : {}),
		},
		{ workload, ownerHash, bootstrap },
	);
	return {
		...profile,
		...(profile.bootstrap
			? { bootstrap: { ...profile.bootstrap, env: [...profile.bootstrap.env, "PI_ROAM_SANDBOX=1"] } }
			: {}),
		labels: {
			[WORKLOAD_LABEL]: workload,
			[SANDBOX_LABEL]: "1",
			[SANDBOX_OWNER_LABEL]: ownerHash,
			[SANDBOX_EXPIRES_LABEL]: new Date(record.expiresAt).toISOString(),
			[SANDBOX_PRESET_LABEL]: preset,
			[SANDBOX_DOCKER_LABEL]: docker ? "1" : "0",
		},
	};
}

/**
 * Whether an inspected container may be deleted as one of our sandboxes. Deletion requires
 * the immutable container ID from the record plus the workload and owner labels written at
 * creation; a same-named or label-copied foreign container is never adopted or deleted.
 */
export function matchesCreatedMachine(
	inspected: unknown,
	record: { container: string; workload: string; ownerHash: string },
): boolean {
	if (inspected === null || typeof inspected !== "object" || Array.isArray(inspected)) return false;
	const container = inspected as Record<string, unknown>;
	const config = container.Config as Record<string, unknown> | undefined;
	const labels = (config?.Labels ?? {}) as Record<string, unknown>;
	return (
		container.Id === record.container &&
		/^[a-f0-9]{64}$/.test(record.container) &&
		labels[WORKLOAD_LABEL] === record.workload &&
		labels[MACHINE_OWNER_LABEL] === record.ownerHash
	);
}

function ociArchitecture(architecture: string): string {
	switch (architecture) {
		case "x86_64":
			return "amd64";
		case "aarch64":
			return "arm64";
		default:
			return architecture;
	}
}

/** Image and engine preflight problems, in plain English with the fix. */
export function imageProblems(
	image: unknown,
	engineArchitecture: unknown,
	tmpfs: Readonly<Record<string, string>> = {},
): string[] {
	const problems: string[] = [];
	if (image === null || typeof image !== "object" || Array.isArray(image))
		return ["Portainer did not return the image. Check the reference and that the API key can see this environment."];
	const record = image as Record<string, unknown>;
	if (typeof record.Id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(record.Id))
		problems.push("The image has no sha256 ID to pin the sandbox to.");
	if (record.Os !== undefined && record.Os !== "linux") problems.push("The image is not a Linux image.");
	if (
		typeof record.Architecture === "string" &&
		typeof engineArchitecture === "string" &&
		ociArchitecture(record.Architecture) !== ociArchitecture(engineArchitecture)
	)
		problems.push(
			`The image is for ${record.Architecture} but the Docker host is ${engineArchitecture}. Pull or build the image for the host architecture.`,
		);
	const config = record.Config;
	const volumes = config && typeof config === "object" ? (config as Record<string, unknown>).Volumes : undefined;
	// Moby skips an image VOLUME only if a mount already covers that destination.
	// Our only permitted mounts are the exact reviewed HostConfig.Tmpfs entries.
	if (
		volumes != null &&
		(typeof volumes !== "object" ||
			Array.isArray(volumes) ||
			Object.keys(volumes).some((path) => !Object.hasOwn(tmpfs, path)))
	)
		problems.push(
			"The image declares a Docker VOLUME outside the reviewed tmpfs mounts. Use an image with no declared volumes, or select tmpfs storage if it covers every declared destination.",
		);

	return problems;
}

export function storageWarnings(driver: unknown, storage: SandboxStorage): string[] {
	if (storage !== "layer") return [];
	if (driver === "overlay2")
		return [
			"The Docker host uses overlay2. A writable-layer size cap needs overlay2 on xfs mounted with pquota; on ext4 the cap cannot be applied and creation will fail rather than run unlimited. Choose tmpfs storage if this host is not set up for quotas.",
		];
	if (driver !== "btrfs" && driver !== "zfs")
		return [
			`The Docker host storage driver is ${typeof driver === "string" ? driver : "unknown"}, which usually cannot cap a writable layer. Creation will fail rather than run unlimited if the cap cannot be applied; tmpfs storage works on any host.`,
		];
	return [];
}
