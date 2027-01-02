import { obj, type Static, str } from "@earendil-works/pi-roam/v1";
import { MachineSelection } from "./machine-contract.ts";

export const PI_ENV = "/usr/local/libexec/pi-env";
export const WORKLOAD_LABEL = "dev.pi-roam.workload";
const FULL_ID = /^[a-f0-9]{64}$/;
const USER = /^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/;
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const WORKLOAD = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const EMPTY = (value: unknown) => value === null || (Array.isArray(value) && value.length === 0);
const NO_MAP = (value: unknown) => EMPTY(value) || (value !== undefined && Object.keys(field(value)).length === 0);
const TLS_FILE = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 2048;
const ONE = (value: unknown, item: string) => Array.isArray(value) && value.length === 1 && value[0] === item;

export const TargetPin = obj({
	selection: MachineSelection,
	revision: str(),
	instance: str(),
	engine: str(),
	backend: str(),
	workload: str(),
	image: str(),
	user: str(),
	started: str(),
	created: str(),
});
export type TargetPin = Static<typeof TargetPin>;
export type Selection = Static<typeof MachineSelection>;

export function refused(reason: string) {
	return new Error(`Portainer container Machine: ${reason}`);
}
export function field(value: unknown): Record<string, unknown> {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	throw refused("required inspection data is missing");
}
function identity(value: unknown) {
	if (typeof value !== "string" || !IDENTITY.test(value)) throw refused("required identity is missing");
	return value;
}
export function fullId(value: unknown): string {
	if (typeof value !== "string" || !FULL_ID.test(value)) throw refused("a full 64-character Docker ID is required");
	return value;
}
function time(value: unknown) {
	if (typeof value !== "string" || value.length > 40 || !(Date.parse(value) > 0))
		throw refused("a valid container lifetime is required");
	return value;
}
function nonRoot(value: unknown) {
	if (typeof value !== "string" || !USER.test(value) || value.split(":").some((id) => Number(id) >= 4294967295))
		throw refused("a numeric, non-root UID and GID are required");
	return value;
}

export function portainerInstance(value: unknown) {
	return identity(field(value).InstanceID);
}

const endpointIssueText = {
	missing: "Portainer did not return the Docker environment. Check the environment ID and the API key's access.",
	different: "Portainer returned a different environment than the one selected.",
	agent: "This environment uses Portainer Agent, which cannot host a container Machine. Choose a direct Docker environment.",
	edgeAgent:
		"This environment uses Edge Agent, which cannot host a container Machine. Choose a direct Docker environment.",
	type: "This is not a direct Docker environment. Choose a direct Docker environment to make a container Machine.",
	offline: "The Docker environment is offline in Portainer. Bring it online, then review again.",
	engine: "The environment's container engine is not Docker.",
	connectionPolicy:
		"This Docker environment does not meet the connection requirements for Machines. Check its settings in Portainer or choose another host.",
	address:
		"The Docker environment does not have a supported direct address. Check the environment in Portainer or choose another host.",
} as const;
export type EndpointIssue = keyof typeof endpointIssueText;
export const describeEndpointIssue = (issue: EndpointIssue) => endpointIssueText[issue];

// One classification for discovery, review and the checks before Make or Work.
// Portainer environment types: 1 Docker, 2 Agent, 4 Edge Agent, 7 Kubernetes.
export function assessEndpoint(value: unknown, expected: number): { issues: EndpointIssue[]; backend?: string } {
	let endpoint: Record<string, unknown>;
	try {
		endpoint = field(value);
	} catch {
		return { issues: ["missing"] };
	}
	const issues: EndpointIssue[] = [];
	const { Id, Type, Status, URL, TLSConfig, ContainerEngine } = endpoint;
	if (Id !== expected) issues.push("different");
	if (Type !== 1) issues.push(Type === 2 ? "agent" : Type === 4 ? "edgeAgent" : "type");
	if (Status !== 1) issues.push("offline");
	if (ContainerEngine !== "docker") issues.push("engine");
	let tls: Record<string, unknown> = {};
	try {
		tls = field(TLSConfig);
	} catch {
		// An absent or malformed configuration fails the same policy below.
	}
	if (
		tls.TLS !== true ||
		tls.TLSSkipVerify !== false ||
		(tls.TLSSkipClientVerify !== undefined && tls.TLSSkipClientVerify !== false) ||
		!TLS_FILE(tls.TLSCACert) ||
		!TLS_FILE(tls.TLSCert) ||
		!TLS_FILE(tls.TLSKey)
	)
		issues.push("connectionPolicy");
	if (
		typeof URL !== "string" ||
		URL.length > 300 ||
		!/^tcp:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\]):[0-9]{1,5}$/.test(URL)
	) {
		issues.push("address");
		return { issues };
	}
	return issues.length ? { issues } : { issues, backend: URL };
}

export function inspectEndpoint(value: unknown, expected: number) {
	const { issues, backend } = assessEndpoint(value, expected);
	if (backend === undefined) throw refused(describeEndpointIssue(issues[0]!));
	return backend;
}

/** A refusal specific to the saved Portainer connection, not a Docker response or a transient network failure. */
export class MachineConnectionError extends Error {
	constructor(cause?: unknown) {
		super(
			"Portainer container Machine: This saved connection cannot be used for Machines. Check Endpoint Settings or choose another source.",
			{ cause },
		);
	}
}

const PEER_VERIFICATION_ERRORS = new Set([
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_CRL",
	"UNABLE_TO_DECRYPT_CERT_SIGNATURE",
	"UNABLE_TO_DECRYPT_CRL_SIGNATURE",
	"UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY",
	"CRL_SIGNATURE_FAILURE",
	"CRL_NOT_YET_VALID",
	"CRL_HAS_EXPIRED",
	"INVALID_CA",
	"INVALID_PURPOSE",
	"PATH_LENGTH_EXCEEDED",
]);

export function machineConnectionFailure(error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const { code, message } = error as NodeJS.ErrnoException;
	if (!code) return error;
	const handshakeReset =
		code === "ECONNRESET" &&
		message === "Client network socket disconnected before secure TLS connection was established";
	return handshakeReset ||
		/^(?:CERT_|ERR_TLS_|ERR_SSL_|ERR_OSSL_(?:SSL|X509)_)/.test(code) ||
		PEER_VERIFICATION_ERRORS.has(code)
		? new MachineConnectionError(error)
		: error;
}

export function inspectEngine(value: unknown) {
	const info = field(value);
	if (info.OSType !== "linux") throw refused("a Linux Docker Engine is required");
	return identity(info.ID);
}

/**
 * The exact container shape a Machine may bind to. The default is the enrolled-container
 * profile from #297. A provisioned sandbox records its own profile (network, storage,
 * limits, labels, optional privileged Docker support) and every connect re-verifies the
 * inspected container against it, so drift or a swapped container fails closed.
 */
export interface ContainerProfile {
	network: "none" | "bridge";
	privileged: boolean;
	/** Exact HostConfig.ReadonlyRootfs; omitted means unchecked (enrolled containers). */
	readonlyRootfs?: boolean;
	/** Exact HostConfig.Tmpfs destinations and options. */
	tmpfs: Readonly<Record<string, string>>;
	/** Expected HostConfig.StorageOpt.size, when the writable layer is quota-capped. */
	storageOptSize?: string;
	/** Expected resource limits; verified exactly when present. */
	limits?: {
		memory: number;
		memorySwap: number;
		nanoCpus: number;
		pids: number;
		logMaxSize: string;
		logMaxFile: string;
	};
	/** Labels that must be present with exactly these values. */
	labels?: Readonly<Record<string, string>>;
	/** Exact stock bootstrap process defaults; the base cannot supply an entrypoint, health check or environment values. */
	bootstrap?: { env: readonly string[]; cwd: string };
	/** Expected Config.Cmd; the sandbox keep-alive. */
	cmd?: readonly string[];
}

export const ENROLLED_PROFILE: ContainerProfile = {
	network: "none",
	privileged: false,
	tmpfs: {},
};

/** Inventory can rule out obvious mismatches; full inspection still verifies the selected container. */
export function dedicatedWorkload(labels: unknown): string | undefined {
	if (labels === null || typeof labels !== "object" || Array.isArray(labels)) return undefined;
	const workload = (labels as Record<string, unknown>)[WORKLOAD_LABEL];
	return typeof workload === "string" &&
		WORKLOAD.test(workload) &&
		!Object.keys(labels).some((label) => label.startsWith("com.docker.swarm.") || label.startsWith("io.kubernetes."))
		? workload
		: undefined;
}

export function inspectContainer(
	value: unknown,
	expected: string,
	profile: ContainerProfile = ENROLLED_PROFILE,
	phase: "created" | "running" | "exited" = "running",
) {
	const container = field(value);
	const {
		Config,
		HostConfig,
		State,
		Mounts,
		Platform,
		Id,
		Image,
		Created,
		AppArmorProfile,
		ProcessLabel,
		NetworkSettings,
	} = container;
	const c = field(Config);
	const h = field(HostConfig);
	const state = field(State);
	if (
		fullId(Id) !== expected ||
		Platform !== "linux" ||
		state.Running !== (phase === "running") ||
		state.Status !== phase ||
		state.Paused !== false ||
		state.Restarting !== false ||
		state.Dead !== false
	)
		throw refused(`the selected Linux container must be ${phase}`);
	const workload = dedicatedWorkload(c.Labels);
	if (!workload) throw refused("a dedicated workload label is required");
	if (typeof Image !== "string" || !/^sha256:[a-f0-9]{64}$/.test(Image)) throw refused("the image ID is missing");
	const user = nonRoot(c.User);
	const network = field(NetworkSettings);
	const networks = Object.keys(field(phase !== "running" ? (network.Networks ?? {}) : network.Networks));
	// Docker reports --tmpfs mounts in HostConfig.Tmpfs, not the top-level Mounts list.
	const tmpfsConfig = h.Tmpfs == null ? {} : field(h.Tmpfs);
	const tmpfsConfigOk =
		Object.keys(tmpfsConfig).length === Object.keys(profile.tmpfs).length &&
		Object.entries(profile.tmpfs).every(([path, options]) => tmpfsConfig[path] === options);
	const pathPolicy = (paths: unknown, required: string) =>
		(profile.privileged && (paths === undefined || EMPTY(paths))) ||
		(Array.isArray(paths) && paths.includes(required));
	const limits = profile.limits;
	const logConfig = limits ? field(h.LogConfig) : {};
	const logOptions = limits ? field(logConfig.Config ?? {}) : {};
	const restart = field(h.RestartPolicy ?? { Name: "", MaximumRetryCount: 0 });
	if (
		h.Privileged !== profile.privileged ||
		h.NetworkMode !== profile.network ||
		h.PublishAllPorts !== false ||
		(phase === "running"
			? networks.length !== 1 || networks[0] !== profile.network
			: networks.some((name) => name !== profile.network)) ||
		!NO_MAP(h.PortBindings) ||
		((phase === "running" ? network.Ports !== null : network.Ports != null) &&
			Object.values(field(network.Ports)).some((port) => port !== null)) ||
		!EMPTY(Mounts) ||
		!EMPTY(h.Binds) ||
		!EMPTY(h.VolumesFrom) ||
		!EMPTY(h.Devices) ||
		!EMPTY(h.DeviceRequests) ||
		!EMPTY(h.DeviceCgroupRules) ||
		(h.Mounts !== undefined && !EMPTY(h.Mounts)) ||
		!tmpfsConfigOk ||
		!EMPTY(h.CapAdd) ||
		(profile.privileged ? !(EMPTY(h.CapDrop) || ONE(h.CapDrop, "ALL")) : !ONE(h.CapDrop, "ALL")) ||
		(h.GroupAdd !== undefined && !EMPTY(h.GroupAdd)) ||
		(h.Links !== undefined && !EMPTY(h.Links)) ||
		(profile.privileged
			? !(EMPTY(h.SecurityOpt) || ONE(h.SecurityOpt, "label=disable"))
			: !ONE(h.SecurityOpt, "no-new-privileges") && !ONE(h.SecurityOpt, "no-new-privileges:true")) ||
		(profile.readonlyRootfs !== undefined && (h.ReadonlyRootfs ?? false) !== profile.readonlyRootfs) ||
		(profile.storageOptSize !== undefined && field(h.StorageOpt ?? {}).size !== profile.storageOptSize) ||
		(profile.storageOptSize === undefined &&
			profile.limits !== undefined &&
			h.StorageOpt != null &&
			!NO_MAP(h.StorageOpt)) ||
		(limits !== undefined &&
			(h.Memory !== limits.memory ||
				h.MemorySwap !== limits.memorySwap ||
				h.NanoCpus !== limits.nanoCpus ||
				h.PidsLimit !== limits.pids ||
				h.OomKillDisable === true ||
				logConfig.Type !== "json-file" ||
				logOptions["max-size"] !== limits.logMaxSize ||
				logOptions["max-file"] !== limits.logMaxFile ||
				(restart.Name !== "no" && restart.Name !== ""))) ||
		(profile.labels !== undefined &&
			Object.entries(profile.labels).some(([label, wanted]) => field(c.Labels)[label] !== wanted)) ||
		(profile.bootstrap !== undefined &&
			(!EMPTY(c.Entrypoint) ||
				!ONE(field(c.Healthcheck).Test, "NONE") ||
				c.WorkingDir !== profile.bootstrap.cwd ||
				!Array.isArray(c.Env) ||
				!c.Env.every(
					(entry) =>
						typeof entry === "string" &&
						(profile.bootstrap!.env.includes(entry) ||
							(entry.trim() === entry && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(entry))),
				) ||
				!profile.bootstrap.env.every((entry) =>
					ONE(
						(c.Env as unknown[]).filter((value) => value === entry),
						entry,
					),
				))) ||
		(profile.cmd !== undefined &&
			(!Array.isArray(c.Cmd) ||
				c.Cmd.length !== profile.cmd.length ||
				profile.cmd.some((part, index) => (c.Cmd as unknown[])[index] !== part))) ||
		(h.PidMode !== "" && h.PidMode !== "private") ||
		(h.IpcMode !== "private" && h.IpcMode !== "none") ||
		h.UsernsMode !== "" ||
		h.UTSMode !== "" ||
		h.CgroupnsMode !== "private" ||
		h.CgroupParent !== "" ||
		h.Runtime !== "runc" ||
		(AppArmorProfile !== "" &&
			AppArmorProfile !== "docker-default" &&
			!(profile.privileged && AppArmorProfile === "unconfined")) ||
		typeof ProcessLabel !== "string" ||
		(!profile.privileged && /unconfined|spc_t/i.test(ProcessLabel)) ||
		(h.Sysctls !== undefined && !NO_MAP(h.Sysctls)) ||
		!pathPolicy(h.MaskedPaths, "/proc/kcore") ||
		!pathPolicy(h.ReadonlyPaths, "/proc/sys")
	)
		throw refused("the container is outside the isolated execution profile");
	return {
		workload,
		image: Image,
		user,
		started: phase === "created" ? "" : time(state.StartedAt),
		created: time(Created),
	};
}

export function sameTarget(a: TargetPin, b: TargetPin) {
	return (
		a.revision === b.revision &&
		a.instance === b.instance &&
		a.engine === b.engine &&
		a.backend === b.backend &&
		a.selection.source === b.selection.source &&
		a.selection.environment === b.selection.environment &&
		a.selection.container === b.selection.container &&
		a.workload === b.workload &&
		a.image === b.image &&
		a.user === b.user &&
		a.started === b.started &&
		a.created === b.created
	);
}

export function daemonArgs(token: string, user: string) {
	if (!/^[a-f0-9]{32}$/.test(token)) throw refused("invalid daemon handshake");
	return {
		AttachStdin: true,
		AttachStdout: true,
		AttachStderr: true,
		Privileged: false,
		Tty: false,
		User: nonRoot(user),
		Cmd: [PI_ENV, "serve", "--token", token],
	};
}
