import {
	arr,
	bool,
	int,
	lit,
	method,
	obj,
	oneOf,
	opt,
	type Schema,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { syncthingPlugin } from "./plugin.ts";

const id = str({ min: 1, max: 128 });
const label = str({ max: 256 });
const path = str({ max: 4096 });
const rate = int({ min: 0, max: 100000000 });
const settings = obj({
	name: label,
	local: bool(),
	global: bool(),
	relays: bool(),
	nat: bool(),
	upload: rate,
	download: rate,
});
const peer = obj({ id, name: label, address: opt(str({ max: 320 })) });
const offer = obj({ id, device: id, label, encrypted: bool() });
const folder = obj({
	id,
	label,
	path,
	peers: arr(id),
	direction: oneOf("sendreceive", "sendonly", "receiveonly"),
	policy: oneOf("off", "simple", "trashcan", "staggered"),
	days: int({ min: 0, max: 36500 }),
	keep: int({ min: 1, max: 10000 }),
});
export type Folder = Static<typeof folder>;
export type Settings = Static<typeof settings>;
export type Peer = Static<typeof peer>;
export type Offer = Static<typeof offer>;
// One shape for the owner's snapshot and the agents' projection, which differ only in folder errors.
const snapshotWith = <E extends Schema>(error: E) =>
	obj({
		revision: str(),
		root: path,
		localID: id,
		version: str(),
		listen: arr(str()),
		settings,
		pending: arr(peer),
		offers: arr(offer),
		peers: arr(obj({ peer, connected: bool(), paused: bool() })),
		folders: arr(
			obj({
				folder,
				completion: arr(obj({ id, state: str(), percent: int() })),
				paused: bool(),
				state: str(),
				needed: int(),
				errors: int(),
				error,
			}),
		),
	});
const snapshot = snapshotWith(str());
/** What agents see of a folder error: a class, never Syncthing's raw text. */
export const FolderProblemSchema = oneOf("", "missing", "permission", "space", "other");
export const AgentSnapshotSchema = snapshotWith(FolderProblemSchema);
export type AgentSnapshot = Static<typeof AgentSnapshotSchema>;
export type Snapshot = Static<typeof snapshot>;
export const SnapshotSchema = snapshot;
export const FolderSchema = folder;
const change = union([
	obj({ kind: lit("settings"), settings }),
	obj({ kind: lit("peer"), peer, source: oneOf("manual", "pending", "edit") }),
	obj({ kind: lit("folder"), folder, source: oneOf("new", "edit", "offer"), from: opt(id), entries: int({ min: 0 }) }),
	obj({ kind: lit("dismiss"), device: id, folder: opt(id) }),
	obj({ kind: lit("control"), target: oneOf("folder", "peer"), id, action: oneOf("pause", "resume", "remove") }),
]);
export type Change = Static<typeof change>;
export const SyncService = syncthingPlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		status: method(obj({}), snapshot),
		browse: method(
			obj({ path }),
			obj({ directories: arr(str()), entries: int(), absolute: path, truncated: opt(bool()) }),
		),
		apply: method(obj({ revision: str(), change }), obj({ saved: lit(true) })),
	},
});
export const SyncthingPaneCloseEvent = obj({ id: int({ min: 1 }) });
export const SyncthingPaneClose = syncthingPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: SyncthingPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});
