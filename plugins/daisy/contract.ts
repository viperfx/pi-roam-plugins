// Shared schemas, preferences and remotes for `rcarmo.daisy`: storage scans of any
// machine Pi Roam can connect to, drawn as a sunburst. Flat node wire format — the
// pane rebuilds the tree, so no recursive schema crosses the wire.

import {
	arr,
	bool,
	Caller,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { FindFilesInputSchema, FindFilesResultSchema } from "../../shared/workspace-finder/schema.ts";
import { DEFAULT_DEPTH, MAX_DEPTH, MAX_NODES } from "./model.ts";
import { daisyPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";
export {
	clampDepth,
	DEFAULT_DEPTH,
	DEFAULT_IGNORES,
	diffSnapshots,
	type FlatNode,
	flatToTree,
	formatBytes,
	largestEntries,
	listSegments,
	MAX_DEPTH,
	MAX_NODES,
	MAX_SEGMENT_PAGE,
	type NodeKind,
	type SegmentDetail,
	type SegmentInfo,
	type SegmentPage,
	type SegmentQuery,
	type SegmentSort,
	segmentDetail,
	segmentInfos,
	sizesByPath,
	type TreeNode,
	validateRoot,
} from "./model.ts";

/** Personal preference toggling whether Daisy appears in session `+` menus. */
export const DaisyPanePreference = daisyPlugin.preference<boolean>("daisy-pane", {
	version: 1,
	schema: bool(),
	default: true,
});

/** Personal preference for the scan depth the pane starts with. */
export const DaisyDepthPreference = daisyPlugin.preference<number>("default-depth", {
	version: 1,
	schema: int({ min: 1, max: MAX_DEPTH }),
	default: DEFAULT_DEPTH,
});

/** Personal preference for remote rescan polling, in seconds (0 = off). */
export const DaisyPollPreference = daisyPlugin.preference<number>("poll-seconds", {
	version: 1,
	schema: union([lit(0), lit(15), lit(30), lit(60), lit(120), lit(300)]),
	default: 30,
});

/** Personal preference for live updates: watch where the machine supports it, poll elsewhere. */
export const DaisyLivePreference = daisyPlugin.preference<boolean>("live-updates", {
	version: 1,
	schema: bool(),
	default: false,
});

export const MachineAccessSchema = union([lit("use"), lit("read"), lit("none")]);
export type DaisyAccess = Static<typeof MachineAccessSchema>;

/** One scan target: a machine of any kind implementing `pi.environments.machine`. */
export const DaisyTargetSchema = obj({
	machine: str({ min: 1, max: 200 }),
	name: str({ max: 300 }),
	/** Machine kind, e.g. `pi.environments.this-device`; label only, never a gate. */
	kind: str({ max: 200 }),
	kindLabel: str({ max: 100 }),
	access: MachineAccessSchema,
	agentsWork: bool(),
	status: union([lit("ready"), lit("unavailable")]),
});
export type DaisyTarget = Static<typeof DaisyTargetSchema>;

export const FlatNodeSchema = obj({
	path: str({ max: 4096 }),
	name: str({ max: 1024 }),
	parent: int({ min: -1 }),
	size: num({ min: 0 }),
	kind: union([lit("dir"), lit("file"), lit("link"), lit("other")]),
	depth: int({ min: 0, max: 64 }),
	partial: bool(),
});

export const ScanResultSchema = obj({
	scanId: str({ min: 1, max: 100 }),
	machine: str({ min: 1, max: 200 }),
	machineName: str({ max: 300 }),
	root: str({ max: 4096 }),
	/** `du` = allocated disk usage; `walk` = apparent sizes from a bounded walk. */
	method: union([lit("du"), lit("walk")]),
	totalBytes: num({ min: 0 }),
	capacityBytes: union([num({ min: 0 }), nul()]),
	freeBytes: union([num({ min: 0 }), nul()]),
	scannedAt: str({ max: 40 }),
	depth: int({ min: 1, max: MAX_DEPTH }),
	nodes: arr(FlatNodeSchema, { max: MAX_NODES + 1024 }),
	truncated: bool(),
	skipped: int({ min: 0 }),
	warnings: arr(str({ max: 500 }), { max: 20 }),
	/** What started this scan: a person/agent request, a filesystem watch, or a poll. */
	trigger: union([lit("manual"), lit("watch"), lit("poll")]),
	/** Previous snapshot of the same workspace, machine, requested root and options. */
	previousScanId: union([str({ max: 100 }), nul()]),
	changedCount: int({ min: 0 }),
	totalDeltaBytes: num(),
	changed: arr(obj({ path: str({ max: 4096 }), deltaBytes: num() }), { max: 200 }),
});
export type ScanResult = Static<typeof ScanResultSchema>;

/** Snapshot identity shared by panes in the originating workspace. */
export const SnapshotMetaSchema = obj({
	scanId: str({ min: 1, max: 100 }),
	/** The raw machine, root and options key, before resolving aliases such as ~. */
	requestKey: str({ min: 1 }),
	machine: str({ min: 1, max: 200 }),
	machineName: str({ max: 300 }),
	root: str({ max: 4096 }),
	method: union([lit("du"), lit("walk")]),
	totalBytes: num({ min: 0 }),
	scannedAt: str({ max: 40 }),
	trigger: union([lit("manual"), lit("watch"), lit("poll")]),
	changedCount: int({ min: 0 }),
	totalDeltaBytes: num(),
	truncated: bool(),
});
export type SnapshotMeta = Static<typeof SnapshotMetaSchema>;

export const ScanArgsSchema = obj({
	scanId: str({ min: 1, max: 100 }),
	workspace: WorkspaceId,
	machine: str({ min: 1, max: 200 }),
	root: str({ min: 1, max: 1024 }),
	depth: opt(int({ min: 1, max: MAX_DEPTH })),
	ignoreDefaults: opt(bool()),
	extraIgnores: opt(arr(str({ min: 1, max: 200 }), { max: 50 })),
	oneFileSystem: opt(bool()),
	/** Respect `.gitignore` files below the root; forces the apparent-size walk. */
	gitignore: opt(bool()),
	/** Include Pi-managed folders; omitted/false excludes and refuses them. */
	includePiFiles: opt(bool()),
});
export type ScanArgs = Static<typeof ScanArgsSchema>;

/** Progress for scans started by the pane's caller. */
export const ScanProgressSchema = obj({
	active: arr(
		obj({
			scanId: str({ max: 100 }),
			phase: str({ max: 100 }),
			entries: int({ min: 0 }),
			startedAt: str({ max: 40 }),
		}),
		{ max: 64 },
	),
});
export type ScanProgress = Static<typeof ScanProgressSchema>;

/** One segment, described identically to the pane and to agents. Id is the path. */
export const SegmentSchema = obj({
	id: str({ max: 4096 }),
	path: str({ max: 4096 }),
	name: str({ max: 1024 }),
	kind: union([lit("dir"), lit("file"), lit("link"), lit("other")]),
	depth: int({ min: 0, max: 64 }),
	sizeBytes: num({ min: 0 }),
	sizeLabel: str({ max: 50 }),
	shareRootPercent: num({ min: 0, max: 100 }),
	shareParentPercent: num({ min: 0, max: 100 }),
	childrenCount: int({ min: 0 }),
	partial: bool(),
	deltaBytes: opt(num()),
});
export type Segment = Static<typeof SegmentSchema>;

export const SegmentQuerySchema = obj({
	workspace: WorkspaceId,
	machine: str({ min: 1, max: 200 }),
	/** Snapshot to read; omitted means the latest for the machine in this workspace. */
	scanId: opt(str({ min: 1, max: 100 })),
	parentPath: opt(str({ max: 4096 })),
	query: opt(str({ max: 500 })),
	sort: opt(union([lit("size"), lit("name"), lit("path"), lit("delta")])),
	offset: opt(int({ min: 0 })),
	limit: opt(int({ min: 1, max: 200 })),
	includeRoot: opt(bool()),
});
export type SegmentQueryArgs = Static<typeof SegmentQuerySchema>;

export const SegmentPageSchema = obj({
	scanId: str({ min: 1, max: 100 }),
	machine: str({ min: 1, max: 200 }),
	machineName: str({ max: 300 }),
	root: str({ max: 4096 }),
	scannedAt: str({ max: 40 }),
	total: int({ min: 0 }),
	offset: int({ min: 0 }),
	segments: arr(SegmentSchema, { max: 200 }),
});
export type SegmentPageResult = Static<typeof SegmentPageSchema>;

export const SegmentDetailQuerySchema = obj({
	workspace: WorkspaceId,
	machine: str({ min: 1, max: 200 }),
	scanId: opt(str({ min: 1, max: 100 })),
	segmentId: str({ min: 1, max: 4096 }),
	limit: opt(int({ min: 1, max: 200 })),
});
export type SegmentDetailQueryArgs = Static<typeof SegmentDetailQuerySchema>;

export const SegmentDetailSchema = obj({
	scanId: str({ min: 1, max: 100 }),
	machine: str({ min: 1, max: 200 }),
	machineName: str({ max: 300 }),
	root: str({ max: 4096 }),
	scannedAt: str({ max: 40 }),
	totalBytes: num({ min: 0 }),
	capacityBytes: union([num({ min: 0 }), nul()]),
	freeBytes: union([num({ min: 0 }), nul()]),
	segment: SegmentSchema,
	parent: union([SegmentSchema, nul()]),
	children: arr(SegmentSchema, { max: 200 }),
	largestDescendants: arr(SegmentSchema, { max: 200 }),
});
export type SegmentDetailResult = Static<typeof SegmentDetailSchema>;

/** The pane's server remote. Admission is a signed-in person; machine access is
 * checked per call (`checkMachine` before any reach). */
export const DaisyAdmin = daisyPlugin.remote("admin", {
	version: 1,
	params: {},
	hostAddress: () => Server({}),
	admission: obj({}),
	state: {
		progress: ScanProgressSchema,
	},
	methods: {
		targets: method(obj({ workspace: WorkspaceId }), arr(DaisyTargetSchema, { max: 500 })),
		scan: method(ScanArgsSchema, ScanResultSchema),
		cancel: method(
			obj({ workspace: WorkspaceId, machine: str({ min: 1, max: 200 }), scanId: str({ min: 1, max: 100 }) }),
			obj({ cancelled: bool() }),
		),
		/** Last completed scan for a machine in this workspace; requires Use. Null when none. */
		lastResult: method(
			obj({ workspace: WorkspaceId, machine: str({ min: 1, max: 200 }) }),
			union([ScanResultSchema, nul()]),
		),
		/** One retained snapshot by scanId (the identity pane, presence and agents share). */
		result: method(
			obj({ workspace: WorkspaceId, machine: str({ min: 1, max: 200 }), scanId: str({ min: 1, max: 100 }) }),
			union([ScanResultSchema, nul()]),
		),
		/** Segments of a snapshot, same ids/paths/sizes the pane draws. */
		segments: method(SegmentQuerySchema, SegmentPageSchema),
		/** One segment by id/path, with children and largest descendants. */
		segment: method(SegmentDetailQuerySchema, union([SegmentDetailSchema, nul()])),
	},
});

/** Person-only folder suggestions. Separate from the scan and agent contracts. */
export const DaisyFolderFinder = daisyPlugin.remote("folder-finder", {
	version: 1,
	params: {},
	hostAddress: () => Server({}),
	admission: obj({}),
	methods: { findFiles: method(FindFilesInputSchema, FindFilesResultSchema) },
});

/** Summary an agent tool returns: totals and the largest entries, not the whole tree. */
export const ScanSummarySchema = obj({
	scanId: str({ min: 1, max: 100 }),
	machine: str({ max: 200 }),
	machineName: str({ max: 300 }),
	root: str({ max: 4096 }),
	method: union([lit("du"), lit("walk")]),
	totalBytes: num({ min: 0 }),
	totalLabel: str({ max: 50 }),
	capacityBytes: union([num({ min: 0 }), nul()]),
	freeBytes: union([num({ min: 0 }), nul()]),
	scannedAt: str({ max: 40 }),
	truncated: bool(),
	skipped: int({ min: 0 }),
	warnings: arr(str({ max: 500 }), { max: 20 }),
	changedCount: int({ min: 0 }),
	totalDeltaBytes: num(),
	largest: arr(
		obj({
			id: str({ max: 4096 }),
			path: str({ max: 4096 }),
			name: str({ max: 1024 }),
			kind: union([lit("dir"), lit("file"), lit("link"), lit("other")]),
			depth: int({ min: 0, max: 64 }),
			sizeBytes: num({ min: 0 }),
			sizeLabel: str({ max: 50 }),
			sharePercent: num({ min: 0, max: 100 }),
			shareParentPercent: num({ min: 0, max: 100 }),
			childrenCount: int({ min: 0 }),
			deltaBytes: opt(num()),
		}),
		{ max: 25 },
	),
});
export type ScanSummary = Static<typeof ScanSummarySchema>;

// A live request, not saved layout state. Reopening later cannot replay a close.
export const DaisyPaneCloseEvent = obj({});

export const DaisyPaneClose = daisyPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: DaisyPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});

/** Scan options a shared view or a viewer's look carries. */
const ScanOptionsShape = {
	depth: int({ min: 1, max: MAX_DEPTH }),
	ignoreDefaults: bool(),
	extraIgnores: arr(str({ min: 1, max: 200 }), { max: 50 }),
	oneFileSystem: bool(),
	gitignore: bool(),
	includePiFiles: bool(),
};

/** The shared view one session's Daisy panes can follow. */
export const DaisyViewSchema = obj({
	revision: int({ min: 0 }),
	machine: str({ max: 200 }),
	root: str({ max: 1024 }),
	...ScanOptionsShape,
	zoomPath: arr(str({ max: 4096 }), { max: 64 }),
	selectedPath: union([str({ max: 4096 }), nul()]),
	byName: str({ max: 200 }),
	updatedAt: str({ max: 40 }),
});
export type DaisyView = Static<typeof DaisyViewSchema>;

/** One pane's presence lease in a session. Identity is stamped by the server. */
export const DaisyViewerSchema = obj({
	tab: str({ min: 1, max: 80 }),
	by: Caller,
	name: str({ max: 200 }),
	machine: str({ max: 200 }),
	root: str({ max: 1024 }),
	zoomPath: arr(str({ max: 4096 }), { max: 64 }),
	selectedPath: union([str({ max: 4096 }), nul()]),
	hoverPath: union([str({ max: 4096 }), nul()]),
	following: bool(),
	visible: bool(),
	updatedAt: str({ max: 40 }),
});
export type DaisyViewer = Static<typeof DaisyViewerSchema>;

export const DaisySharedSchema = obj({
	view: union([DaisyViewSchema, nul()]),
	here: arr(DaisyViewerSchema, { max: 128 }),
	snapshot: union([SnapshotMetaSchema, nul()]),
	updating: bool(),
	watching: bool(),
	lastError: union([str({ max: 500 }), nul()]),
});
export type DaisyShared = Static<typeof DaisySharedSchema>;

const LookShape = {
	tab: str({ min: 1, max: 80 }),
	machine: str({ max: 200 }),
	root: str({ max: 1024 }),
	...ScanOptionsShape,
	zoomPath: arr(str({ max: 4096 }), { max: 64 }),
	selectedPath: union([str({ max: 4096 }), nul()]),
	hoverPath: union([str({ max: 4096 }), nul()]),
	following: bool(),
	visible: bool(),
	live: bool(),
	pollSeconds: int({ min: 0, max: 3600 }),
};

/**
 * Session-scoped shared state for multiplayer Daisy panes: the shared view,
 * presence leases (which double as update leases — one watcher/poller per
 * machine+root+options however many panes look), and the latest snapshot
 * reference. Server-hosted because scans run on the server; admission needs
 * session Read, and state is redacted per viewer by machine access.
 */
export const DaisySession = daisyPlugin.remote("session", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server({}),
	admission: obj({}),
	state: {
		shared: DaisySharedSchema,
	},
	methods: {
		look: method(obj(LookShape), obj({ ok: bool() })),
		leave: method(obj({ tab: str({ min: 1, max: 80 }) }), obj({ ok: bool() })),
		setView: method(
			obj({
				machine: str({ min: 1, max: 200 }),
				root: str({ min: 1, max: 1024 }),
				...ScanOptionsShape,
				zoomPath: arr(str({ max: 4096 }), { max: 64 }),
				selectedPath: union([str({ max: 4096 }), nul()]),
				revision: int({ min: 0 }),
			}),
			obj({ revision: int({ min: 0 }), applied: bool() }),
		),
	},
});
