import { type ProxmoxAuthConfig, requestProxmoxApi } from "./client.ts";
import type { GuestMachineSelection } from "./contract.ts";

const UID = /^[a-z2-7]{20}$/;
const drift = () => new Error("The running Proxmox guest or its QEMU Guest Agent configuration could not be verified.");

export type QgaGuestPin = {
	readonly hostPid: number;
	readonly registration: { readonly uid: string; readonly rtime: number } | null;
};

export function qgaAgentEnabled(setting: unknown) {
	if (setting === 1 || setting === true) return true;
	if (typeof setting !== "string" || setting.length > 256) return false;
	const values = new Map<string, string>();
	for (const [index, part] of setting.split(",").entries()) {
		const fields = part.split("=");
		if (fields.length !== 2 && !(index === 0 && fields.length === 1)) return false;
		let key = fields.length === 1 ? "enabled" : fields[0]!;
		const value = fields.at(-1)!;
		if (key === "freeze-fs-on-backup" || key === "guest-fsfreeze") key = "freeze-fs";
		if (values.has(key)) return false;
		if (
			key === "type"
				? !/^(?:virtio|isa)$/.test(value)
				: !["enabled", "fstrim_cloned_disks", "freeze-fs", "sync-time-on-resume"].includes(key) ||
					!/^[01]$/.test(value)
		)
			return false;
		values.set(key, value);
	}
	return values.get("enabled") === "1";
}

function record(body: unknown): Record<string, unknown> {
	if (!body || typeof body !== "object" || Array.isArray(body)) throw drift();
	return body as Record<string, unknown>;
}

/** No agent command is used to establish source identity, running state, or VM.Audit access. */
export async function inspectQgaGuest(
	auth: ProxmoxAuthConfig,
	guest: GuestMachineSelection,
	signal: AbortSignal,
): Promise<QgaGuestPin> {
	if (
		guest.type !== "qemu" ||
		new URL(auth.baseUrl).protocol !== "https:" ||
		auth.allowDestructive !== true ||
		auth.readOnly !== false
	)
		throw drift();
	const registration = await readRunningGuestRegistration(auth, guest, signal);
	const path = `/nodes/${encodeURIComponent(guest.node)}/qemu/${guest.vmid}`;
	const config = record(await getGuestData(auth, signal, `${path}/config`, { current: 1 }));
	if (
		config.lock !== undefined ||
		(config.template !== undefined && config.template !== 0 && config.template !== false) ||
		!qgaAgentEnabled(config.agent)
	)
		throw drift();
	const hostPid = await readRunningGuestPid(auth, guest, signal);
	// The older-PVE fallback only becomes a usable pin when combined with the non-root agent probe's boot ID.
	return { hostPid, registration };
}

async function getGuestData(
	auth: ProxmoxAuthConfig,
	signal: AbortSignal,
	path: string,
	query?: Record<string, unknown>,
) {
	const reply = await requestProxmoxApi(auth, { method: "GET", path, query, timeoutMs: 5_000 }, { signal });
	return record(reply.body).data;
}

function checkGuestAddress(guest: GuestMachineSelection) {
	if (
		!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(guest.node) ||
		!Number.isSafeInteger(guest.vmid) ||
		guest.vmid < 100 ||
		guest.vmid > 999_999_999
	)
		throw drift();
}

export async function readRunningGuestRegistration(
	auth: ProxmoxAuthConfig,
	guest: GuestMachineSelection,
	signal: AbortSignal,
) {
	checkGuestAddress(guest);
	const rows = await getGuestData(auth, signal, "/cluster/resources", { type: "vm" });
	if (!Array.isArray(rows)) throw drift();
	const matching = rows.filter(
		(entry) => entry?.vmid === guest.vmid && (entry.type === "qemu" || entry.type === "lxc"),
	);
	if (matching.length !== 1) throw drift();
	const selected = record(matching[0]);
	if (
		selected.type !== guest.type ||
		selected.node !== guest.node ||
		(typeof selected.name === "string" && selected.name.trim()
			? selected.name.trim()
			: `${guest.type}-${guest.vmid}`) !== guest.name.trim() ||
		selected.status !== "running" ||
		selected.lock !== undefined ||
		(selected.template !== undefined && selected.template !== 0 && selected.template !== false)
	)
		throw drift();
	let registration: QgaGuestPin["registration"] = null;
	const uid = selected.uid;
	const rtime = selected.rtime;
	if (uid !== undefined || rtime !== undefined) {
		if (
			typeof uid !== "string" ||
			!UID.test(uid) ||
			typeof rtime !== "number" ||
			!Number.isSafeInteger(rtime) ||
			rtime < 1 ||
			rtime > 999_999_999_999_999 ||
			rows.some((entry) => entry !== selected && entry?.uid === uid)
		)
			throw drift();
		registration = { uid, rtime };
	}
	return registration;
}

export async function readRunningGuestPid(auth: ProxmoxAuthConfig, guest: GuestMachineSelection, signal: AbortSignal) {
	checkGuestAddress(guest);
	const status = record(
		await getGuestData(
			auth,
			signal,
			`/nodes/${encodeURIComponent(guest.node)}/${guest.type}/${guest.vmid}/status/current`,
		),
	);
	const hostPid = status.pid;
	if (
		status.status !== "running" ||
		(guest.type === "qemu" && status.qmpstatus !== "running") ||
		status.lock !== undefined ||
		(status.template !== undefined && status.template !== 0 && status.template !== false) ||
		typeof hostPid !== "number" ||
		!Number.isSafeInteger(hostPid) ||
		hostPid < 1 ||
		hostPid > 2_147_483_647
	)
		throw drift();
	signal.throwIfAborted();
	return hostPid;
}

export function sameQgaGuest(expected: QgaGuestPin, observed: QgaGuestPin) {
	return (
		expected.hostPid === observed.hostPid &&
		expected.registration?.uid === observed.registration?.uid &&
		expected.registration?.rtime === observed.registration?.rtime
	);
}
