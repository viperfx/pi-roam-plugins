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
export function inspectEndpoint(value: unknown, expected: number) {
	const { Id, Type, Status, URL, TLSConfig, ContainerEngine } = field(value);
	const tls = field(TLSConfig);
	if (
		Id !== expected ||
		Type !== 1 ||
		Status !== 1 ||
		ContainerEngine !== "docker" ||
		tls.TLS !== true ||
		tls.TLSSkipVerify !== false ||
		(tls.TLSSkipClientVerify !== undefined && tls.TLSSkipClientVerify !== false) ||
		!TLS_FILE(tls.TLSCACert) ||
		!TLS_FILE(tls.TLSCert) ||
		!TLS_FILE(tls.TLSKey) ||
		typeof URL !== "string" ||
		URL.length > 300 ||
		!/^tcp:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\]):[0-9]{1,5}$/.test(URL)
	)
		throw refused("an online direct Docker endpoint with verified mutual TLS is required");
	return URL;
}
export function inspectEngine(value: unknown) {
	const info = field(value);
	if (info.OSType !== "linux") throw refused("a Linux Docker Engine is required");
	return identity(info.ID);
}

export function inspectContainer(value: unknown, expected: string) {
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
		state.Running !== true ||
		state.Status !== "running" ||
		state.Paused !== false ||
		state.Restarting !== false ||
		state.Dead !== false
	)
		throw refused("the selected Linux container must be running");
	const workload = field(c.Labels)[WORKLOAD_LABEL];
	if (
		typeof workload !== "string" ||
		!WORKLOAD.test(workload) ||
		Object.keys(field(c.Labels)).some(
			(label) => label.startsWith("com.docker.swarm.") || label.startsWith("io.kubernetes."),
		)
	)
		throw refused("a dedicated workload label is required");
	if (typeof Image !== "string" || !/^sha256:[a-f0-9]{64}$/.test(Image)) throw refused("the image ID is missing");
	const user = nonRoot(c.User);
	const network = field(NetworkSettings);
	const networks = Object.keys(field(network.Networks));
	if (
		h.Privileged !== false ||
		h.NetworkMode !== "none" ||
		h.PublishAllPorts !== false ||
		networks.length !== 1 ||
		networks[0] !== "none" ||
		!NO_MAP(h.PortBindings) ||
		(network.Ports !== null && Object.values(field(network.Ports)).some((port) => port !== null)) ||
		!EMPTY(Mounts) ||
		!EMPTY(h.Binds) ||
		!EMPTY(h.VolumesFrom) ||
		!EMPTY(h.Devices) ||
		!EMPTY(h.DeviceRequests) ||
		!EMPTY(h.DeviceCgroupRules) ||
		(h.Mounts !== undefined && !EMPTY(h.Mounts)) ||
		(h.Tmpfs !== undefined && !NO_MAP(h.Tmpfs)) ||
		!EMPTY(h.CapAdd) ||
		!ONE(h.CapDrop, "ALL") ||
		(h.GroupAdd !== undefined && !EMPTY(h.GroupAdd)) ||
		(h.Links !== undefined && !EMPTY(h.Links)) ||
		(!ONE(h.SecurityOpt, "no-new-privileges") && !ONE(h.SecurityOpt, "no-new-privileges:true")) ||
		(h.PidMode !== "" && h.PidMode !== "private") ||
		(h.IpcMode !== "private" && h.IpcMode !== "none") ||
		h.UsernsMode !== "" ||
		h.UTSMode !== "" ||
		h.CgroupnsMode !== "private" ||
		h.CgroupParent !== "" ||
		h.Runtime !== "runc" ||
		(AppArmorProfile !== "" && AppArmorProfile !== "docker-default") ||
		typeof ProcessLabel !== "string" ||
		/unconfined|spc_t/i.test(ProcessLabel) ||
		(h.Sysctls !== undefined && !NO_MAP(h.Sysctls)) ||
		h.MaskedPaths === null ||
		!Array.isArray(h.MaskedPaths) ||
		!h.MaskedPaths.includes("/proc/kcore") ||
		h.ReadonlyPaths === null ||
		!Array.isArray(h.ReadonlyPaths) ||
		!h.ReadonlyPaths.includes("/proc/sys")
	)
		throw refused("the container is outside the isolated execution profile");
	return { workload, image: Image, user, started: time(state.StartedAt), created: time(Created) };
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
