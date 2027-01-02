import { arr, int, nul, obj, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { ClusterKind } from "./contract.ts";
import { proxmoxPlugin } from "./plugin.ts";

const MAX_SLOTS = 256;
const token = str({ min: 36, max: 36 });
const schema = obj({
	era: union([token, nul()]),
	slots: arr(obj({ vmid: int({ min: 100, max: 999_999_999 }), token }), { max: MAX_SLOTS }),
});
export type Epoch = Static<typeof schema>;
const empty: Epoch = { era: null, slots: [] };

// A native-only fence: guest mutations must not alter readiness or saved SSH associations.
export const GuestEpoch = proxmoxPlugin.thingValue(ClusterKind, "native-guest-epoch", { version: 1, schema, empty });

export function guestEpoch(epoch: Epoch | undefined, vmid: number) {
	return epoch?.slots.find((row) => row.vmid === vmid)?.token ?? epoch?.era ?? null;
}

export function advanceGuestEpoch(value: Epoch, vmid: number, token: string): Epoch {
	const rest = value.slots.filter((row) => row.vmid !== vmid);
	// Never evict a slot back to its original token. Overflow makes other pins stale too.
	return rest.length >= MAX_SLOTS ? { era: token, slots: [] } : { ...value, slots: [...rest, { vmid, token }] };
}

export function lifecycleGuest(method: string, pathname: string, body: unknown, query?: unknown) {
	if (method === "GET") return undefined;
	const parts = ["", ...pathname.split("/").filter(Boolean).map(decodeURIComponent)];
	const [, group, node, kind, id, action = ""] = parts;
	if (group !== "nodes" || !node || (kind !== "qemu" && kind !== "lxc")) return undefined;
	const params =
		query && typeof query === "object" && !Array.isArray(query) ? (query as Record<string, unknown>) : undefined;
	const fields =
		body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
	const match =
		parts.length === 4 ||
		(action === "status" && /^(?:stop|shutdown|reboot|reset)$/.test(parts[6] ?? "")) ||
		action === "migrate" ||
		action === "remote_migrate" ||
		action === "template" ||
		(action === "snapshot" && parts[7] === "rollback") ||
		(action === "config" && (fields?.template !== undefined || params?.template !== undefined)) ||
		(method === "DELETE" && parts.length === 5);
	if (!match) return undefined;
	const raw = parts.length === 4 ? (fields?.vmid ?? params?.vmid) : id;
	if (typeof raw !== "number" && (typeof raw !== "string" || !/^\d{3,9}$/.test(raw))) return undefined;
	const vmid = Number(raw);
	return Number.isSafeInteger(vmid) && vmid >= 100 && vmid <= 999_999_999 ? vmid : undefined;
}
