// Inbox request types and the owner and agent contracts for agent access to Syncthing.

import {
	admin,
	arr,
	bool,
	int,
	lit,
	method,
	obj,
	oneOf,
	opt,
	Server,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { AgentSnapshotSchema, FolderSchema } from "./contract.ts";
import { syncthingPlugin } from "./plugin.ts";

/** How long an owner has to answer an agent's review. */
export const REVIEW_MS = 15 * 60_000;
const DeviceId = str({ min: 1, max: 128 });
const FolderId = str({ min: 1, max: 128 });
const Name = str({ max: 256 });

export const ScopeSchema = oneOf("inspect", "operate");
export const PhaseSchema = oneOf("starting", "running", "stopped", "unavailable");
export const DaemonStatusSchema = obj({ phase: PhaseSchema, since: int({ min: 0 }) });
export const GrantSchema = obj({
	session: str(),
	/** The session's name as the owner sees it, when it can be located. */
	name: opt(str()),
	scope: ScopeSchema,
	granted: int({ min: 0 }),
	until: int({ min: 0 }),
});
export const OperationStatusSchema = oneOf("awaiting approval", "applying", "applied", "refused", "stale", "failed");
export const OperationSchema = obj({
	id: str(),
	session: str(),
	name: opt(str()),
	kind: oneOf("access", "change", "daemon", "restore"),
	summary: str(),
	status: OperationStatusSchema,
	created: int({ min: 0 }),
	detail: opt(str()),
});

// Reviews an agent asks the owner for. The server raises them, follows the answer and
// checks the answering person, the grant and the reviewed target again before acting.
export const AccessReview = syncthingPlugin.request("access-review", {
	version: 1,
	input: obj({ scope: ScopeSchema, hours: int({ min: 1, max: 168 }), why: str({ max: 500 }) }),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: admin },
	raisedBy: "agents",
	title: "Let this session’s agents use Syncthing",
	lasts: REVIEW_MS,
	// Neutral preview: the agent's own words appear only as a labelled field in the review.
	describe: ({ scope, hours }) =>
		`${scope === "operate" ? "Operate" : "Inspect"} Syncthing for ${hours} ${hours === 1 ? "hour" : "hours"}.`,
});

/** One labelled value of a review. Values are complete; a proposal that cannot fit is refused. */
export const ReviewDetailSchema = obj({ label: str({ min: 1, max: 80 }), value: str({ max: 4096 }) });
export type ReviewDetail = Static<typeof ReviewDetailSchema>;
export const MAX_REVIEW_DETAILS = 64;
export const ChangeReview = syncthingPlugin.request("change-review", {
	version: 1,
	// `action` is a fixed phrase chosen by the server; names and paths appear only in `details`.
	input: obj({ action: str({ min: 1, max: 120 }), details: arr(ReviewDetailSchema, { max: MAX_REVIEW_DETAILS }) }),
	answer: obj({ allow: bool() }),
	answeredBy: { atLeast: admin },
	raisedBy: "agents",
	title: "Approve a Syncthing change",
	lasts: REVIEW_MS,
	describe: ({ action }) => action,
});

// Reminders the server raises for the owner. Previews omit paths and full device IDs.
export const OfferNotice = syncthingPlugin.request("offer-notice", {
	version: 1,
	input: obj({
		kind: oneOf("device", "folder"),
		device: DeviceId,
		name: Name,
		folder: opt(FolderId),
		label: opt(Name),
		encrypted: bool(),
	}),
	answer: obj({ handled: bool() }),
	answeredBy: { atLeast: admin },
	title: "Syncthing request",
	lasts: 14 * 24 * 60 * 60_000,
	// Names and labels come from the other device; keep them out of the preview.
	describe: ({ kind, device }) =>
		kind === "device"
			? `A device wants to pair with this Pi. Its ID begins ${device.slice(0, 7)}.`
			: `A paired device offers a folder. The device ID begins ${device.slice(0, 7)}.`,
});

export const DaemonAlert = syncthingPlugin.request("daemon-alert", {
	version: 1,
	input: obj({ since: int({ min: 0 }) }),
	answer: obj({ handled: bool() }),
	answeredBy: { atLeast: admin },
	title: "Syncthing is unavailable",
	lasts: 7 * 24 * 60 * 60_000,
	describe: () => "The managed Syncthing daemon has not been running for several minutes. Synchronisation is paused.",
});

// Owner-only controls for the pane, preferences and Inbox forms.
export const SyncOwner = syncthingPlugin.remote("owner", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		daemon: method(obj({}), DaemonStatusSchema),
		control: method(obj({ action: oneOf("start", "stop", "restart") }), DaemonStatusSchema),
		grants: method(obj({}), obj({ grants: arr(GrantSchema) })),
		revoke: method(obj({ session: str() }), obj({ revoked: bool() })),
		operations: method(obj({}), obj({ operations: arr(OperationSchema) })),
	},
});

const devicePeer = { id: DeviceId, name: Name, address: opt(str({ max: 320 })) };
export const DeviceChangeSchema = union([
	obj({ action: lit("pair"), ...devicePeer }),
	obj({ action: lit("accept"), ...devicePeer }),
	obj({ action: lit("edit"), ...devicePeer }),
	obj({ action: lit("dismiss"), id: DeviceId }),
	obj({ action: oneOf("pause", "resume", "remove"), id: DeviceId }),
]);
export type DeviceChange = Static<typeof DeviceChangeSchema>;
export const FolderChangeSchema = union([
	obj({ action: lit("share"), folder: FolderSchema }),
	obj({ action: lit("accept"), from: DeviceId, folder: FolderSchema }),
	obj({ action: lit("edit"), folder: FolderSchema }),
	obj({ action: lit("dismiss"), id: FolderId, from: DeviceId }),
	obj({ action: oneOf("pause", "resume", "remove"), id: FolderId }),
]);
export type FolderChange = Static<typeof FolderChangeSchema>;
export const ChangeResultSchema = obj({ applied: bool(), operation: opt(str()), phase: opt(PhaseSchema) });
/** A directory below the sync root, as agents list it. Shared by the worker tool and the server. */
export const DirectoryListingSchema = obj({
	absolute: str(),
	entries: int({ min: 0 }),
	directories: arr(str()),
	truncated: opt(bool()),
});
export const VersionsSchema = obj({
	versions: arr(obj({ version: str(), original: str(), archived: str(), size: int({ min: 0 }) })),
	truncated: bool(),
});
export const VersionSchema = obj({ version: str(), original: str(), archived: str(), size: int({ min: 0 }) });

// Session workers only. The server reads the session from the caller, never from arguments.
export const SyncAgents = syncthingPlugin.remote("agents", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		requestAccess: method(
			obj({ scope: ScopeSchema, hours: int({ min: 1, max: 168 }), why: str({ max: 500 }) }),
			obj({ operation: str() }),
		),
		access: method(obj({}), obj({ grant: opt(GrantSchema) })),
		operation: method(
			obj({ operation: str({ min: 1, max: 64 }), wait: opt(int({ min: 0, max: 50 })) }),
			obj({ status: OperationStatusSchema, summary: str(), detail: opt(str()) }),
		),
		overview: method(obj({}), AgentSnapshotSchema),
		daemon: method(obj({}), DaemonStatusSchema),
		control: method(obj({ action: oneOf("start", "stop", "restart") }), ChangeResultSchema),
		directories: method(obj({ path: str({ max: 4096 }) }), DirectoryListingSchema),
		device: method(obj({ change: DeviceChangeSchema }), ChangeResultSchema),
		folder: method(obj({ change: FolderChangeSchema }), ChangeResultSchema),
		versions: method(obj({ folder: FolderId, under: opt(str({ max: 4096 })) }), VersionsSchema),
		restore: method(
			obj({ folder: FolderId, version: str({ min: 1, max: 4096 }), to: opt(str({ min: 1, max: 4096 })) }),
			ChangeResultSchema,
		),
	},
});
