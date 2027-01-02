// Server facet for `rcarmo.daisy`: serves the pane remote (`DaisyAdmin`), the
// session shared-state remote (`DaisySession`, multiplayer presence + shared
// view) and the worker service (`DaisyService`).
//
// Every scan checks the machine rule first (`checkMachine`: Use for a person,
// Work for an agent), then reaches the machine through the keeper — one
// interface for This device, SSH hosts, Radius and Hydra machines, and any
// future machine kind. Scans are bounded, argv-only and cancellable, and are
// shared: concurrent requests for the same machine+root+options join one scan,
// and live updates run one watcher (This device, via the machine env's watch)
// or one poller (remote machines) per key however many panes are looking.
// Snapshots are retained by scanId so the pane, presence and agent tools all
// refer to the same segments by the same ids.

import { setTimeout as sleep } from "node:timers/promises";
import {
	allow,
	BACKGROUND_CONTEXT,
	type Caller,
	type Context,
	type Ctx,
	callerKeyOf,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	type ThingId,
	type Watchable,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine, Machines } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, Gives, ServerRuntime, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import {
	checkMachine,
	MachineConnections,
	type MachineKeep,
	machineAccess,
	machineAnswer,
	reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { completeFolderPath } from "../../shared/workspace-finder/file-search.ts";
import {
	DaisyAdmin,
	DaisyDepthPreference,
	DaisyFolderFinder,
	DaisyLivePreference,
	DaisyPanePreference,
	DaisyPollPreference,
	DaisySession,
	type DaisyShared,
	type DaisyTarget,
	type DaisyView,
	type DaisyViewer,
	messages,
	type ScanArgs,
	type ScanProgress,
	type ScanResult,
	type ScanSummary,
	type SegmentDetailQueryArgs,
	type SegmentDetailResult,
	type SegmentPageResult,
	type SegmentQueryArgs,
	type SnapshotMeta,
} from "./contract.ts";
import {
	ambiguousPath,
	clampDepth,
	diffSnapshots,
	expandRoot,
	formatBytes,
	isUnder,
	largestEntries,
	listSegments,
	REACH_TIMEOUT_MS,
	segmentDetail,
	segmentInfos,
	sizesByPath,
	validateRoot,
} from "./model.ts";
import { DaisyService } from "./own.ts";
import { daisyPlugin } from "./plugin.ts";
import { admitScanRoot, scanHost } from "./scan.ts";
import {
	acquireWatch,
	clampPollSeconds,
	LEASE_MS,
	nextPollDelayMs,
	WATCH_DEBOUNCE_MS,
	WATCH_SAFETY_POLL_MS,
	type WatchOptions,
	watchKey,
	workspaceKey,
} from "./updates.ts";

async function valueOnce<T>(member: Watchable<T>, ctx: Context): Promise<T> {
	const watched = await member.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

const KIND_LABELS: Record<string, string> = {
	"pi.environments.this-device": "This device",
	"pi.ssh.host": "SSH host",
	"pi.radius.machine": "Radius machine",
	"rcarmo.hydra.machine": "Hydra machine",
};
const THIS_DEVICE_KIND = "pi.environments.this-device";
const MAX_SNAPSHOTS = 32;
const MAX_SESSIONS = 128;
const MAX_VIEWERS_PER_SESSION = 128;
const MAX_WATCH_KEYS = 64;
const SCAN_TIMEOUT_COOLDOWN_MS = 15_000;
const SCAN_ABORT_COOLDOWN_MS = 2_000;
const WATCH_STOP_TIMEOUT_MS = 5_000;

export function kindLabel(kind: string): string {
	return KIND_LABELS[kind] ?? "Machine";
}

type Trigger = ScanResult["trigger"];
type ThingsRef = Reference<typeof Things>;

interface ActiveScan {
	readonly workspace: WorkspaceId;
	readonly scanId: string;
	readonly machine: string;
	readonly ownerKey: string;
	readonly startedAt: string;
	phase: string;
	entries: number;
	readonly controller: AbortController;
	readonly promise: Promise<ScanResult>;
}

interface ViewerLease {
	/** Server-stamped identity: caller key + client tab, so tabs cannot be spoofed. */
	readonly id: string;
	readonly row: DaisyViewer;
	readonly expiresAt: number;
	readonly pollSeconds: number;
	readonly live: boolean;
	readonly accessUse: boolean;
	readonly caller: Caller;
	readonly options: WatchOptions;
}

interface SessionState {
	view: DaisyView | null;
	readonly viewers: Map<string, ViewerLease>;
	snapshot: SnapshotMeta | null;
	updating: boolean;
	statusMachine: string;
	lastError: string | null;
	readonly listeners: Set<(value: SessionPublication) => void>;
}

interface SessionPublication extends DaisyShared {
	readonly updateSource: string;
	readonly watchSource: string;
	readonly errorSource: string;
}

interface WatchEntry {
	readonly key: string;
	readonly controller: AbortController;
	readonly machine: string;
	readonly root: string;
	readonly options: WatchOptions;
	readonly workspace: WorkspaceId;
	/** Leases by session+tab; only Use leases drive scans. */
	readonly leases: Map<string, ViewerLease>;
	kind: string | undefined;
	checking: boolean;
	cycling: boolean;
	failures: number;
	timer: ReturnType<typeof setTimeout> | undefined;
	timerDueAt: number;
	debounce: ReturnType<typeof setTimeout> | undefined;
	watcherStop: (() => Promise<void>) | undefined;
	watching: boolean;
	watchFailed: boolean;
	lastError: string | null;
}

interface LiveRunner {
	readonly context: Context;
	readonly things: ThingsRef;
	keep(): MachineKeep;
	root<T>(call: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>, context: Context): Promise<T>;
}

function optionsOf(args: {
	depth?: number | undefined;
	ignoreDefaults?: boolean | undefined;
	extraIgnores?: readonly string[] | undefined;
	oneFileSystem?: boolean | undefined;
	gitignore?: boolean | undefined;
	includePiFiles?: boolean | undefined;
}): WatchOptions {
	return {
		depth: clampDepth(args.depth),
		ignoreDefaults: args.ignoreDefaults ?? true,
		extraIgnores: [...(args.extraIgnores ?? [])].slice(0, 50),
		oneFileSystem: args.oneFileSystem ?? false,
		gitignore: args.gitignore ?? false,
		includePiFiles: args.includePiFiles ?? false,
	};
}

function snapshotMeta(result: ScanResult, requestKey: string): SnapshotMeta {
	return {
		scanId: result.scanId,
		requestKey,
		machine: result.machine,
		machineName: result.machineName,
		root: result.root,
		method: result.method,
		totalBytes: result.totalBytes,
		scannedAt: result.scannedAt,
		trigger: result.trigger,
		changedCount: result.changedCount,
		totalDeltaBytes: result.totalDeltaBytes,
		truncated: result.truncated,
	};
}

export default defineFacet((host, self) => {
	self.contribute(Preferences, [DaisyPanePreference, DaisyDepthPreference, DaisyPollPreference, DaisyLivePreference]);

	const active = new Map<string, ActiveScan>();
	const inFlightByKey = new Map<string, ActiveScan>();
	const timedOutUntil = new Map<string, number>();
	const snapshots = new Map<string, { workspace: WorkspaceId; requestKey: string; result: ScanResult }>();
	const sessions = new Map<string, SessionState>();
	const watches = new Map<string, WatchEntry>();
	const progressListeners = new Set<() => void>();
	const background = new Set<Promise<void>>();
	let liveRunner: LiveRunner | undefined;

	function track(job: Promise<void>): void {
		background.add(job);
		void job.catch(() => {}).finally(() => background.delete(job));
	}

	const progress = (ownerKey: string): ScanProgress => ({
		active: [...active.values()]
			.filter((scan) => scan.ownerKey === ownerKey)
			.map((scan) => ({
				scanId: scan.scanId,
				phase: scan.phase,
				entries: scan.entries,
				startedAt: scan.startedAt,
			})),
	});
	const notifyProgress = () => {
		for (const listener of progressListeners) listener();
	};

	function sessionState(session: string): SessionState {
		let state = sessions.get(session);
		if (!state) {
			if (sessions.size >= MAX_SESSIONS) {
				const idle = [...sessions].find(([, candidate]) => !candidate.listeners.size && !candidate.viewers.size);
				if (!idle) throw invalid("args", "daisy: too many active Daisy sessions");
				sessions.delete(idle[0]);
				for (const entry of watches.values()) if (entry.workspace === idle[0]) retireWatch(entry);
			}
			state = {
				view: null,
				viewers: new Map(),
				snapshot: null,
				updating: false,
				statusMachine: "",
				lastError: null,
				listeners: new Set(),
			};
			sessions.set(session, state);
		}
		return state;
	}

	function watchEntryFor(session: string, state: SessionState): WatchEntry | undefined {
		if (state.view?.machine) {
			const entry = watches.get(
				workspaceKey(session, watchKey(state.view.machine, state.view.root, optionsOf(state.view))),
			);
			if (entry) return entry;
		}
		for (const lease of state.viewers.values()) {
			if (!lease.row.machine || !lease.row.root) continue;
			const entry = watches.get(workspaceKey(session, watchKey(lease.row.machine, lease.row.root, lease.options)));
			if (entry) return entry;
		}
		return undefined;
	}

	function sharedOf(session: string, state: SessionState): SessionPublication {
		const entry = watchEntryFor(session, state);
		return {
			view: state.view,
			here: [...state.viewers.values()].map((lease) => lease.row),
			snapshot: state.snapshot,
			updating: state.updating,
			watching: entry?.watching ?? false,
			lastError: entry?.lastError ?? state.lastError,
			updateSource: state.statusMachine,
			watchSource: entry?.machine ?? "",
			errorSource: entry?.lastError ? entry.machine : state.statusMachine,
		};
	}

	function sessionMatches(session: string, state: SessionState, workspace: WorkspaceId, key: string): boolean {
		if (session !== workspace) return false;
		if (state.view && watchKey(state.view.machine, state.view.root, optionsOf(state.view)) === key) return true;
		return [...state.viewers.values()].some(
			(lease) =>
				lease.row.machine && lease.row.root && watchKey(lease.row.machine, lease.row.root, lease.options) === key,
		);
	}

	function publishSession(session: string): void {
		const state = sessions.get(session);
		if (!state) return;
		const value = sharedOf(session, state);
		for (const listener of state.listeners) listener(value);
	}

	/** Targets for the caller in a workspace, with kind labels for display only. */
	async function targets(
		workspace: WorkspaceId,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
	): Promise<DaisyTarget[]> {
		const machines = await ctx.get(Machines, { workspace });
		try {
			const listed = await valueOnce(machines.machines, ctx);
			return await Promise.all(
				listed.rows.map(async (row) => {
					let kind = "";
					try {
						kind = (await things.kindOf({ thing: row.machine as ThingId }, ctx)) ?? "";
					} catch {
						kind = "";
					}
					return {
						machine: row.machine,
						name: row.name,
						kind,
						kindLabel: kindLabel(kind),
						access: row.access,
						agentsWork: row.agentsWork,
						status: row.status,
					};
				}),
			);
		} finally {
			machines.release();
		}
	}

	function retain(result: ScanResult, workspace: WorkspaceId, requestKey: string): void {
		snapshots.set(workspaceKey(workspace, result.scanId), { workspace, requestKey, result });
		while (snapshots.size > MAX_SNAPSHOTS) {
			const oldest = snapshots.keys().next().value;
			if (oldest === undefined) break;
			snapshots.delete(oldest);
		}
	}

	function latestSnapshot(workspace: WorkspaceId, machine: string, requestKey?: string): ScanResult | undefined {
		return [...snapshots.values()]
			.reverse()
			.find(
				(entry) =>
					entry.workspace === workspace &&
					entry.result.machine === machine &&
					(requestKey === undefined || entry.requestKey === requestKey),
			)?.result;
	}

	function publishSnapshot(result: ScanResult, workspace: WorkspaceId, key: string): void {
		const meta = snapshotMeta(result, key);
		for (const [session, state] of sessions) {
			if (sessionMatches(session, state, workspace, key)) {
				state.snapshot = meta;
				state.updating = false;
				state.statusMachine = result.machine;
				state.lastError = null;
				publishSession(session);
			}
		}
	}

	async function runScan(
		args: ScanArgs,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
		keep: MachineKeep,
		trigger: Trigger = "manual",
	): Promise<ScanResult> {
		const options = optionsOf(args);
		const key = watchKey(args.machine, args.root, options);
		const workspace = args.workspace;
		const requestKey = workspaceKey(workspace, key);
		const id = workspaceKey(workspace, args.scanId);
		const machine = args.machine as ThingId;
		// The machine rule first, even for joiners: reachMachine does not check
		// the caller, and a shared scan must not leak to someone without access.
		const answer = await machineAnswer(things, workspace, machine, caller, ctx);
		checkMachine(machine, caller, answer);
		ctx.abortSignal?.throwIfAborted();
		if (active.has(id) || snapshots.has(id)) throw invalid("args", "daisy: this scan ID is already in use here");
		const joined = inFlightByKey.get(requestKey);
		if (joined) {
			const result = await joined.promise;
			ctx.abortSignal?.throwIfAborted();
			checkMachine(machine, caller, await machineAnswer(things, workspace, machine, caller, ctx));
			return result;
		}
		const now = Date.now();
		for (const [machine, until] of timedOutUntil) if (until <= now) timedOutUntil.delete(machine);
		if (
			timedOutUntil.has(args.machine) ||
			active.size >= 64 ||
			[...active.values()].some((scan) => scan.machine === args.machine)
		) {
			throw invalid("args", "daisy: a scan is already running on this machine", {
				message: messages.message("busyMachine"),
			});
		}

		const controller = new AbortController();
		const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, controller.signal]) : controller.signal;
		let resolveScan!: (result: ScanResult) => void;
		let rejectScan!: (error: unknown) => void;
		const promise = new Promise<ScanResult>((resolve, reject) => {
			resolveScan = resolve;
			rejectScan = reject;
		});
		// Joiners await the same promise; a rejection with no joiner is still
		// delivered to the first caller, so silence the duplicate channel.
		promise.catch(() => {});
		const scan: ActiveScan = {
			workspace,
			scanId: args.scanId,
			machine: args.machine,
			ownerKey: callerKeyOf(caller),
			startedAt: new Date().toISOString(),
			phase: "Connecting",
			entries: 0,
			controller,
			promise,
		};
		active.set(id, scan);
		inFlightByKey.set(requestKey, scan);
		notifyProgress();
		for (const [session, state] of sessions) {
			if (sessionMatches(session, state, workspace, key)) {
				state.updating = true;
				state.statusMachine = args.machine;
				publishSession(session);
			}
		}
		try {
			const reachCtx = withAbortSignal(AbortSignal.any([signal, AbortSignal.timeout(REACH_TIMEOUT_MS)]), ctx);
			let machineHost: Awaited<ReturnType<typeof reachMachine>>;
			try {
				machineHost = await reachMachine(things, keep, workspace, machine, reachCtx);
			} catch (error) {
				ctx.abortSignal?.throwIfAborted();
				throw invalid(
					"args",
					`daisy: machine could not be reached (${error instanceof Error ? error.message : String(error)})`,
					{ message: messages.message("unreachable") },
				);
			}
			if (!machineHost) {
				throw invalid("args", "daisy: machine is not available here", {
					message: messages.message("notAvailableHere"),
				});
			}
			const rootError = validateRoot(args.root, machineHost.platform);
			if (rootError) {
				throw invalid("args", `daisy: ${rootError}`, { message: messages.message("invalidRoot") });
			}
			const root = expandRoot(args.root, machineHost.home, machineHost.platform);
			const outcome = await scanHost(
				machineHost,
				{
					root,
					depth: options.depth,
					ignoreDefaults: options.ignoreDefaults,
					extraIgnores: options.extraIgnores,
					oneFileSystem: options.oneFileSystem,
					gitignore: options.gitignore,
					includePiFiles: options.includePiFiles,
					signal,
					onProgress: (phase, entries) => {
						scan.phase = phase;
						scan.entries = entries;
						notifyProgress();
					},
				},
				withAbortSignal(signal, ctx),
			);
			const rows = await targets(workspace, ctx, things).catch(() => []);
			ctx.abortSignal?.throwIfAborted();
			controller.signal.throwIfAborted();
			checkMachine(machine, caller, await machineAnswer(things, workspace, machine, caller, ctx));
			ctx.abortSignal?.throwIfAborted();
			controller.signal.throwIfAborted();
			const resolvedRoot = outcome.nodes[0]?.path ?? root;
			const latest = latestSnapshot(workspace, args.machine, key);
			const previous = latest?.root === resolvedRoot ? latest : undefined;
			const diff = previous
				? diffSnapshots(previous.nodes, outcome.nodes)
				: { changed: [], changedCount: 0, totalDeltaBytes: 0 };
			const result: ScanResult = {
				scanId: args.scanId,
				machine: args.machine,
				machineName: rows.find((row) => row.machine === args.machine)?.name ?? args.machine,
				root: resolvedRoot,
				method: outcome.method,
				totalBytes: outcome.totalBytes,
				capacityBytes: outcome.capacity?.totalBytes ?? null,
				freeBytes: outcome.capacity?.freeBytes ?? null,
				scannedAt: new Date().toISOString(),
				depth: options.depth,
				nodes: outcome.nodes.map((node) => ({ ...node })),
				truncated: outcome.truncated,
				skipped: outcome.skipped,
				warnings: outcome.warnings.slice(0, 20),
				trigger,
				previousScanId: previous?.scanId ?? null,
				changedCount: diff.changedCount,
				totalDeltaBytes: diff.totalDeltaBytes,
				changed: diff.changed,
			};
			retain(result, workspace, key);
			publishSnapshot(result, workspace, key);
			resolveScan(result);
			return result;
		} catch (error) {
			// The transport may still be releasing an aborted command or reader.
			if (error instanceof Error && error.name === "TimeoutError")
				timedOutUntil.set(args.machine, Date.now() + SCAN_TIMEOUT_COOLDOWN_MS);
			else if (signal.aborted) timedOutUntil.set(args.machine, Date.now() + SCAN_ABORT_COOLDOWN_MS);
			rejectScan(error);
			for (const [session, state] of sessions) {
				if (sessionMatches(session, state, workspace, key)) {
					state.updating = false;
					state.statusMachine = args.machine;
					state.lastError = "Daisy could not scan this folder.";
					publishSession(session);
				}
			}
			throw error;
		} finally {
			active.delete(id);
			if (inFlightByKey.get(requestKey) === scan) inFlightByKey.delete(requestKey);
			notifyProgress();
		}
	}

	function previousSizes(workspace: WorkspaceId, result: ScanResult): Map<string, number> | undefined {
		const previous = result.previousScanId
			? snapshots.get(workspaceKey(workspace, result.previousScanId))?.result
			: undefined;
		return previous ? sizesByPath(previous.nodes) : undefined;
	}

	function summarise(workspace: WorkspaceId, result: ScanResult): ScanSummary {
		const infos = segmentInfos(result.nodes, previousSizes(workspace, result));
		return {
			scanId: result.scanId,
			machine: result.machine,
			machineName: result.machineName,
			root: result.root,
			method: result.method,
			totalBytes: result.totalBytes,
			totalLabel: formatBytes(result.totalBytes),
			capacityBytes: result.capacityBytes,
			freeBytes: result.freeBytes,
			scannedAt: result.scannedAt,
			truncated: result.truncated,
			skipped: result.skipped,
			warnings: result.warnings,
			changedCount: result.changedCount,
			totalDeltaBytes: result.totalDeltaBytes,
			largest: largestEntries(result.nodes, 15).map((node) => {
				const info = infos.get(node.path)!;
				return {
					id: info.id,
					path: info.path,
					name: info.name,
					kind: info.kind,
					depth: info.depth,
					sizeBytes: info.sizeBytes,
					sizeLabel: info.sizeLabel,
					sharePercent: info.shareRootPercent,
					shareParentPercent: info.shareParentPercent,
					childrenCount: info.childrenCount,
					...(info.deltaBytes !== undefined ? { deltaBytes: info.deltaBytes } : {}),
				};
			}),
		};
	}

	/** Retained arbitrary-root data requires the same machine authority as a new scan. */
	async function readableSnapshot(
		workspace: WorkspaceId,
		machine: string,
		scanId: string | undefined,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
	): Promise<ScanResult | null> {
		const answer = await machineAnswer(things, workspace, machine as ThingId, caller, ctx);
		checkMachine(machine as ThingId, caller, answer);
		const result = scanId
			? snapshots.get(workspaceKey(workspace, scanId))?.result
			: latestSnapshot(workspace, machine);
		return result && result.machine === machine ? result : null;
	}

	async function segmentsFor(
		args: SegmentQueryArgs,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
	): Promise<SegmentPageResult | null> {
		const result = await readableSnapshot(
			args.workspace as WorkspaceId,
			args.machine,
			args.scanId,
			caller,
			ctx,
			things,
		);
		if (!result) return null;
		const page = listSegments(
			result.nodes,
			{
				parentPath: args.parentPath,
				query: args.query,
				sort: args.sort,
				offset: args.offset,
				limit: args.limit,
				includeRoot: args.includeRoot,
			},
			previousSizes(args.workspace, result),
		);
		return {
			scanId: result.scanId,
			machine: result.machine,
			machineName: result.machineName,
			root: result.root,
			scannedAt: result.scannedAt,
			total: page.total,
			offset: page.offset,
			segments: page.segments.map((segment) => ({ ...segment })),
		};
	}

	async function segmentFor(
		args: SegmentDetailQueryArgs,
		caller: Caller,
		ctx: Ctx<PiRoamPrincipal>,
		things: ThingsRef,
	): Promise<SegmentDetailResult | null> {
		const result = await readableSnapshot(
			args.workspace as WorkspaceId,
			args.machine,
			args.scanId,
			caller,
			ctx,
			things,
		);
		if (!result) return null;
		const detail = segmentDetail(result.nodes, args.segmentId, previousSizes(args.workspace, result), args.limit);
		if (!detail) return null;
		return {
			scanId: result.scanId,
			machine: result.machine,
			machineName: result.machineName,
			root: result.root,
			scannedAt: result.scannedAt,
			totalBytes: result.totalBytes,
			capacityBytes: result.capacityBytes,
			freeBytes: result.freeBytes,
			segment: { ...detail.segment },
			parent: detail.parent ? { ...detail.parent } : null,
			children: detail.children.map((segment) => ({ ...segment })),
			largestDescendants: detail.largestDescendants.map((segment) => ({ ...segment })),
		};
	}

	// Live jobs use the contribution's holds, not references from individual remotes.
	function liveLeases(entry: WatchEntry, now = Date.now()): ViewerLease[] {
		return [...entry.leases.values()].filter(
			(lease) => lease.expiresAt > now && lease.live && lease.row.visible && lease.accessUse,
		);
	}

	function current(entry: WatchEntry, runner: LiveRunner): boolean {
		return (
			liveRunner === runner &&
			watches.get(entry.key) === entry &&
			!entry.controller.signal.aborted &&
			!runner.context.abortSignal?.aborted &&
			liveLeases(entry).length > 0
		);
	}

	function watchContext(entry: WatchEntry, runner: LiveRunner): Context {
		const signals = [entry.controller.signal];
		if (runner.context.abortSignal) signals.push(runner.context.abortSignal);
		return withAbortSignal(AbortSignal.any(signals), runner.context);
	}

	async function authorisedLease(
		entry: WatchEntry,
		runner: LiveRunner,
		context: Context,
	): Promise<ViewerLease | undefined> {
		return runner.root(async (ctx) => {
			for (const lease of liveLeases(entry)) {
				if (!current(entry, runner)) break;
				try {
					const access = await ctx.get(SessionAccess, {
						session: entry.workspace as SessionId,
						callerKey: callerKeyOf(lease.caller),
					});
					try {
						if (!(await valueOnce(access.answer, ctx))?.ticks.includes("read")) continue;
					} finally {
						access.release();
					}
					const answer = await machineAnswer(
						runner.things,
						entry.workspace,
						entry.machine as ThingId,
						lease.caller,
						ctx,
					);
					const renewed = entry.leases.get(lease.id);
					if (
						current(entry, runner) &&
						renewed &&
						liveLeases(entry).includes(renewed) &&
						machineAccess(lease.caller, answer) === "use"
					)
						return renewed;
				} catch {
					// A failed or withdrawn reference grants no access.
				}
			}
			return undefined;
		}, context);
	}

	function stopWatch(entry: WatchEntry): void {
		clearTimeout(entry.timer);
		clearTimeout(entry.debounce);
		entry.timer = undefined;
		entry.debounce = undefined;
		const stop = entry.watcherStop;
		entry.watcherStop = undefined;
		entry.watching = false;
		if (stop) track(stop());
	}

	function retireWatch(entry: WatchEntry): void {
		if (watches.get(entry.key) === entry) watches.delete(entry.key);
		entry.controller.abort();
		stopWatch(entry);
	}

	function queueCycle(entry: WatchEntry, runner: LiveRunner, trigger: Trigger, delay: number): void {
		if (!current(entry, runner)) return;
		clearTimeout(entry.debounce);
		entry.debounce = setTimeout(() => track(updateCycle(entry, runner, trigger)), delay);
		entry.debounce.unref?.();
	}

	async function updateCycle(entry: WatchEntry, runner: LiveRunner, trigger: Trigger): Promise<void> {
		if (!current(entry, runner) || entry.cycling) return;
		if ([...active.values()].some((scan) => scan.machine === entry.machine)) {
			queueCycle(entry, runner, trigger, WATCH_DEBOUNCE_MS);
			return;
		}
		entry.cycling = true;
		const ctx = watchContext(entry, runner);
		try {
			const lease = await authorisedLease(entry, runner, ctx);
			if (!lease || !current(entry, runner)) {
				retireWatch(entry);
				return;
			}
			await runner.root(
				(call) =>
					runScan(
						{
							scanId: `${trigger}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
							workspace: entry.workspace,
							machine: entry.machine,
							root: entry.root,
							...entry.options,
							extraIgnores: [...entry.options.extraIgnores],
						},
						lease.caller,
						call,
						runner.things,
						runner.keep(),
						trigger,
					),
				ctx,
			);
			entry.failures = 0;
			entry.lastError = null;
		} catch {
			entry.failures += 1;
			entry.lastError = "Daisy could not refresh this folder.";
		} finally {
			entry.cycling = false;
			scheduleWatch(entry, runner, true);
			publishSession(entry.workspace);
		}
	}

	function scheduleWatch(entry: WatchEntry, runner: LiveRunner, force = false): void {
		if (!current(entry, runner)) return;
		const leases = liveLeases(entry);
		const delay = entry.watching
			? WATCH_SAFETY_POLL_MS
			: nextPollDelayMs({
					requestedSeconds: leases.map((lease) => lease.pollSeconds),
					consecutiveFailures: entry.failures,
					liveLeases: leases.length,
				});
		if (delay === undefined) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
			return;
		}
		const dueAt = Date.now() + delay;
		if (!force && entry.timer && entry.timerDueAt <= dueAt) return;
		clearTimeout(entry.timer);
		entry.timerDueAt = dueAt;
		entry.timer = setTimeout(
			() => {
				entry.timer = undefined;
				track(updateCycle(entry, runner, entry.watching ? "watch" : "poll"));
			},
			Math.max(0, dueAt - Date.now()),
		);
		entry.timer.unref?.();
	}

	async function startWatcher(entry: WatchEntry, runner: LiveRunner, ctx: Context): Promise<void> {
		const signal = AbortSignal.any([
			ctx.abortSignal ?? entry.controller.signal,
			AbortSignal.timeout(REACH_TIMEOUT_MS),
		]);
		const attempt = withAbortSignal(signal, ctx);
		const target = entry.machine as ThingId;
		const machine = await reachMachine(runner.things, runner.keep(), entry.workspace, target, attempt);
		if (!machine || validateRoot(entry.root, machine.platform)) throw new Error("Folder not available");
		const { root, containsHidden } = await admitScanRoot(
			machine,
			expandRoot(entry.root, machine.home, machine.platform),
			attempt,
			entry.options.includePiFiles,
		);
		if (containsHidden) {
			entry.watchFailed = true;
			entry.lastError = "This folder contains Pi-managed data. Live updates use polling only.";
			return;
		}
		if (!(await authorisedLease(entry, runner, attempt))) return;
		attempt.abortSignal?.throwIfAborted();
		const exactIgnores = entry.options.ignoreDefaults
			? ["node_modules", ".git", ".svn", "__pycache__", "dist", ".next", ".turbo", "coverage"]
			: [];
		const stop = await acquireWatch(
			async () => {
				const watched = await machine.env.watch(
					[{ path: root, recursive: true, exclude: { names: exactIgnores } }],
					(change) => {
						if (!current(entry, runner)) return;
						if (change.kind === "failed") {
							entry.watchFailed = true;
							entry.lastError = "Filesystem watch stopped; polling instead.";
							stopWatch(entry);
							scheduleWatch(entry, runner);
							publishSession(entry.workspace);
							return;
						}
						if (entry.watching) queueCycle(entry, runner, "watch", WATCH_DEBOUNCE_MS);
					},
					ctx,
				);
				if (!watched.ok) throw new Error("Filesystem watch refused");
				return watched.value;
			},
			async () => !entry.watchFailed && !!(await authorisedLease(entry, runner, attempt)),
			(watcher) => watcher.stop(withAbortSignal(AbortSignal.timeout(WATCH_STOP_TIMEOUT_MS), BACKGROUND_CONTEXT)),
			signal,
		);
		if (!stop) return;
		if (entry.watchFailed || !current(entry, runner) || attempt.abortSignal?.aborted) {
			track(stop());
			return;
		}
		entry.watcherStop = stop;
		entry.watching = true;
		entry.lastError = null;
	}

	function reconcileWatch(entry: WatchEntry): void {
		const runner = liveRunner;
		if (!runner) return;
		if (!current(entry, runner)) {
			retireWatch(entry);
			return;
		}
		if (entry.checking) return;
		entry.checking = true;
		const ctx = watchContext(entry, runner);
		track(
			(async () => {
				try {
					if (!(await authorisedLease(entry, runner, ctx))) {
						retireWatch(entry);
						return;
					}
					entry.kind ??= (await runner.things.kindOf({ thing: entry.machine as ThingId }, ctx)) ?? "";
					if (
						current(entry, runner) &&
						entry.kind === THIS_DEVICE_KIND &&
						!entry.watcherStop &&
						!entry.watchFailed
					)
						await startWatcher(entry, runner, ctx);
				} catch {
					entry.watchFailed = true;
					entry.lastError = "Filesystem watch unavailable; polling instead.";
				} finally {
					entry.checking = false;
					scheduleWatch(entry, runner);
					publishSession(entry.workspace);
				}
			})(),
		);
	}

	function registerLease(session: WorkspaceId, lease: ViewerLease): boolean {
		const { row } = lease;
		if (!row.machine || !row.root || !lease.live || !lease.accessUse || !row.visible) {
			dropLease(session, lease.id);
			return true;
		}
		const key = workspaceKey(session, watchKey(row.machine, row.root, lease.options));
		for (const other of watches.values()) {
			if (other.workspace === session && other.key !== key && other.leases.delete(lease.id)) reconcileWatch(other);
		}
		let entry = watches.get(key);
		if (!entry) {
			if (watches.size >= MAX_WATCH_KEYS) return false;
			entry = {
				key,
				controller: new AbortController(),
				machine: row.machine,
				root: row.root,
				options: lease.options,
				workspace: session,
				leases: new Map(),
				kind: undefined,
				checking: false,
				cycling: false,
				failures: 0,
				timer: undefined,
				timerDueAt: 0,
				debounce: undefined,
				watcherStop: undefined,
				watching: false,
				watchFailed: false,
				lastError: null,
			};
			watches.set(key, entry);
		}
		entry.leases.set(lease.id, lease);
		reconcileWatch(entry);
		return true;
	}

	function dropLease(session: string, leaseId: string): void {
		for (const entry of watches.values()) {
			if (entry.workspace === session && entry.leases.delete(leaseId)) reconcileWatch(entry);
		}
	}

	function sweep(): void {
		const now = Date.now();
		for (const [session, state] of sessions) {
			let changed = false;
			for (const [id, lease] of state.viewers) {
				if (lease.expiresAt <= now) {
					state.viewers.delete(id);
					dropLease(session, id);
					changed = true;
				}
			}
			if (changed) publishSession(session);
		}
		for (const entry of watches.values()) reconcileWatch(entry);
	}

	contribute(host, daisyPlugin.id("runner"), (runnerSelf) => {
		const things = runnerSelf.get(Things, {});
		const keeper = runnerSelf.registry(MachineConnections);
		const runtime = runnerSelf.registry(ServerRuntime);
		runnerSelf.onLive(async (context) => {
			const signal = context.abortSignal;
			if (!signal || signal.aborted) return;
			const runner: LiveRunner = {
				things,
				keep: () => keeper.value,
				context,
				root: (call, ctx) => runtime.value.host.root(call, ctx, { principal: { kind: "server" } }),
			};
			liveRunner = runner;
			const sweeper = setInterval(sweep, 5_000);
			sweeper.unref?.();
			sweep();
			try {
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			} finally {
				clearInterval(sweeper);
				if (liveRunner === runner) liveRunner = undefined;
				for (const entry of watches.values()) retireWatch(entry);
				for (const scan of active.values()) scan.controller.abort();
				const settled = new AbortController();
				try {
					await Promise.race([
						Promise.allSettled([...background, ...[...active.values()].map((scan) => scan.promise)]),
						sleep(WATCH_STOP_TIMEOUT_MS, undefined, { ref: false, signal: settled.signal }),
					]);
				} finally {
					settled.abort();
				}
				snapshots.clear();
				timedOutUntil.clear();
			}
		});
	});

	host.serve(
		DaisyAdmin,
		(_params, principal, _admitted, adminSelf) => {
			const things = adminSelf.get(Things, {});
			const keep = adminSelf.registry(MachineConnections);
			const ownerKey = callerKeyOf(callerOfPrincipal(principal));
			const progressCell = adminSelf.writable(progress(ownerKey));
			const push = () => progressCell.set(progress(ownerKey));
			adminSelf.onLive(async (ctx) => {
				progressListeners.add(push);
				push();
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) resolve();
						else ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					progressListeners.delete(push);
				}
			});
			const personCaller = (ctx: Ctx<PiRoamPrincipal>): Caller => {
				if (!ctx.principal) throw forbidden("daisy: sign-in required");
				return callerOfPrincipal(ctx.principal);
			};
			return {
				progress: adminSelf.derive([progressCell], ([value]) => value),
				targets: async ({ workspace }, ctx) => targets(workspace, ctx, things),
				scan: async (args, ctx) => runScan(args, personCaller(ctx), ctx, things, keep.value),
				cancel: async ({ workspace, machine, scanId }, ctx) => {
					const caller = personCaller(ctx);
					const id = workspaceKey(workspace, scanId);
					const scan = active.get(id);
					if (!scan || scan.machine !== machine || scan.ownerKey !== callerKeyOf(caller))
						return { cancelled: false };
					const answer = await machineAnswer(things, workspace, machine as ThingId, caller, ctx);
					if (machineAccess(caller, answer) !== "use" || active.get(id) !== scan) return { cancelled: false };
					scan.controller.abort();
					return { cancelled: true };
				},
				lastResult: async ({ workspace, machine }, ctx) =>
					readableSnapshot(workspace, machine, undefined, personCaller(ctx), ctx, things),
				result: async ({ workspace, machine, scanId }, ctx) =>
					readableSnapshot(workspace, machine, scanId, personCaller(ctx), ctx, things),
				segments: async (args, ctx) => {
					const page = await segmentsFor(args, personCaller(ctx), ctx, things);
					if (!page) {
						throw invalid("args", "daisy: no retained scan snapshot for that machine", {
							message: messages.message("noSnapshot"),
						});
					}
					return page;
				},
				segment: async (args, ctx) => segmentFor(args, personCaller(ctx), ctx, things),
			};
		},
		{
			admit: (_params, principal) =>
				principal?.kind === "person" || principal?.kind === "server" || principal === undefined
					? constant(allow({}))
					: constant(deny("daisy: signed-in readers only")),
		},
	);

	host.serve(
		DaisyFolderFinder,
		(_params, _principal, _admitted, finderSelf) => {
			const things = finderSelf.get(Things, {});
			const keep = finderSelf.registry(MachineConnections);
			return {
				findFiles: async ({ workspace, machine, query, limit }, ctx) => {
					if (ctx.principal?.kind !== "person") throw forbidden("daisy: sign-in required");
					if (!machine) throw invalid("args", "daisy: choose a machine for folder completion");
					const caller = callerOfPrincipal(ctx.principal);
					const checkAccess = async () =>
						checkMachine(machine, caller, await machineAnswer(things, workspace, machine, caller, ctx));
					await checkAccess();
					ctx.abortSignal?.throwIfAborted();
					const at = await reachMachine(
						things,
						keep.value,
						workspace,
						machine,
						withAbortSignal(AbortSignal.timeout(REACH_TIMEOUT_MS), ctx),
					);
					if (!at) throw invalid("args", "daisy: the selected machine is unavailable");
					const ambiguousFolder = () =>
						invalid("args", "daisy: ambiguous POSIX folder path (U+FFFD)", {
							message: messages.message("ambiguousFolder"),
						});
					// Check the full query too: its final component is a search prefix,
					// not part of the directory the finder checks before enumeration.
					if (ambiguousPath(query, at.platform)) throw ambiguousFolder();
					let omitted = false;
					const result = await completeFolderPath({
						host: at,
						reach: { kind: "use" },
						workspace,
						query,
						...(limit === undefined ? {} : { limit }),
						context: ctx,
						// Called for the expanded and canonical parent before opening the
						// reader, then for each candidate. Keep unambiguous siblings.
						allowDirectory: (path) => {
							if (ambiguousPath(path, at.platform)) {
								omitted = true;
								return false;
							}
							return !at.hidden.some((hidden) => isUnder(path, hidden, at.platform));
						},
					});
					await checkAccess();
					ctx.abortSignal?.throwIfAborted();
					if (omitted && !result.items.length) throw ambiguousFolder();
					return { machine, ...result };
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal?.kind === "person" ? allow({}) : deny("daisy: signed-in readers only")),
		},
	);

	host.serve(
		DaisySession,
		({ session }, principal, _admitted, sessionSelf) => {
			const things = sessionSelf.get(Things, {});
			const state = sessionState(session);
			const caller = callerOfPrincipal(principal);
			const selfKey = callerKeyOf(caller);
			const answers = sessionSelf.get(Gives, { workspace: session, callerKey: selfKey }).answers;
			const cell = sessionSelf.writable(sharedOf(session, state));
			sessionSelf.onLive(async (ctx) => {
				const listener = (value: SessionPublication) => {
					if (!ctx.abortSignal?.aborted) cell.set(value);
				};
				state.listeners.add(listener);
				listener(sharedOf(session, state));
				try {
					await new Promise<void>((resolve) => {
						if (ctx.abortSignal?.aborted) resolve();
						else ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
				} finally {
					state.listeners.delete(listener);
				}
			});
			const accessFor = (given: Record<string, { implements?: string } | undefined>, machine: string): string => {
				if (!machine) return "none";
				const answer = given[machine];
				return machineAccess(caller, answer?.implements === Machine.name ? (answer as never) : undefined);
			};
			return {
				shared: sessionSelf.derive([cell, answers], ([value, given]) => {
					const viewAccess = value.view ? accessFor(given, value.view.machine) : "none";
					const snapshotAccess = value.snapshot ? accessFor(given, value.snapshot.machine) : "none";
					return {
						view:
							value.view && viewAccess === "use"
								? value.view
								: value.view
									? {
											...value.view,
											machine: "",
											root: "",
											extraIgnores: [],
											zoomPath: [],
											selectedPath: null,
										}
									: null,
						here: value.here.map((row) =>
							accessFor(given, row.machine) === "use"
								? row
								: { ...row, machine: "", root: "", zoomPath: [], selectedPath: null, hoverPath: null },
						),
						snapshot: value.snapshot && snapshotAccess === "use" ? value.snapshot : null,
						updating: value.updating && accessFor(given, value.updateSource) === "use",
						watching: value.watching && accessFor(given, value.watchSource) === "use",
						lastError: accessFor(given, value.errorSource) === "use" ? value.lastError : null,
					};
				}),
				look: async (args, ctx) => {
					if (ctx.principal?.kind !== "person") throw forbidden("daisy: signed-in people only");
					const person = callerOfPrincipal(ctx.principal);
					let accessUse = false;
					if (args.machine) {
						const answer = await machineAnswer(
							things,
							session as WorkspaceId,
							args.machine as ThingId,
							person,
							ctx,
						).catch(() => undefined);
						accessUse = machineAccess(person, answer) === "use";
					}
					const row: DaisyViewer = {
						tab: args.tab,
						by: person,
						name: ctx.principal.name ?? "",
						machine: accessUse ? args.machine : "",
						root: accessUse ? args.root : "",
						zoomPath: accessUse ? args.zoomPath : [],
						selectedPath: accessUse ? args.selectedPath : null,
						hoverPath: accessUse ? args.hoverPath : null,
						following: args.following,
						visible: args.visible,
						updatedAt: new Date().toISOString(),
					};
					const lease: ViewerLease = {
						id: `${callerKeyOf(person)}:${args.tab}`,
						row,
						expiresAt: Date.now() + LEASE_MS,
						pollSeconds: clampPollSeconds(args.pollSeconds),
						live: args.live,
						accessUse,
						caller: person,
						options: optionsOf(args),
					};
					if (state.viewers.size >= MAX_VIEWERS_PER_SESSION && !state.viewers.has(lease.id)) {
						return { ok: false };
					}
					state.viewers.set(lease.id, lease);
					if (!registerLease(session as WorkspaceId, lease)) {
						state.statusMachine = row.machine;
						state.lastError = "Live updates unavailable: too many watched folders on this server.";
					}
					publishSession(session);
					return { ok: true };
				},
				leave: async ({ tab }, ctx) => {
					if (ctx.principal?.kind !== "person") return { ok: false };
					const id = `${callerKeyOf(callerOfPrincipal(ctx.principal))}:${tab}`;
					state.viewers.delete(id);
					dropLease(session, id);
					publishSession(session);
					return { ok: true };
				},
				setView: async (args, ctx) => {
					if (ctx.principal?.kind !== "person") throw forbidden("daisy: signed-in people only");
					const person = callerOfPrincipal(ctx.principal);
					const answer = await machineAnswer(things, session as WorkspaceId, args.machine as ThingId, person, ctx);
					if (machineAccess(person, answer) !== "use") {
						throw forbidden("daisy: changing the shared view needs Use access on the machine");
					}
					const current = state.view?.revision ?? 0;
					if (args.revision !== current) return { revision: current, applied: false };
					state.view = {
						revision: current + 1,
						machine: args.machine,
						root: args.root,
						depth: args.depth,
						ignoreDefaults: args.ignoreDefaults,
						extraIgnores: args.extraIgnores,
						oneFileSystem: args.oneFileSystem,
						gitignore: args.gitignore,
						includePiFiles: args.includePiFiles,
						zoomPath: args.zoomPath,
						selectedPath: args.selectedPath,
						byName: ctx.principal.name ?? "",
						updatedAt: new Date().toISOString(),
					};
					const key = watchKey(args.machine, args.root, optionsOf(args));
					const latest = latestSnapshot(session as WorkspaceId, args.machine, key);
					state.snapshot = latest ? snapshotMeta(latest, key) : null;
					state.updating = false;
					state.statusMachine = args.machine;
					state.lastError = null;
					publishSession(session);
					return { revision: state.view.revision, applied: true };
				},
			};
		},
		{
			admit: ({ session }, principal, admitSelf) => {
				const admitted = allow({});
				const denied = deny("daisy: no access to this session");
				if (!principal) return constant(denied);
				if (principal.kind === "server") return constant(admitted);
				if (principal.kind === "worker") {
					return constant(principal.session === session ? admitted : denied);
				}
				const caller = callerOfPrincipal(principal);
				const { answer } = admitSelf.get(SessionAccess, { session, callerKey: callerKeyOf(caller) });
				return admitSelf.derive([answer], ([given]) => (given?.ticks.includes("read") ? admitted : denied));
			},
		},
	);

	host.serve(
		DaisyService,
		(_params, principal, { session }, svcSelf) => {
			const things = svcSelf.get(Things, {});
			const keep = svcSelf.registry(MachineConnections);
			const epochCell = svcSelf.writable(1);
			return {
				epoch: svcSelf.derive([epochCell], ([n]) => n),
				targets: async (_args, ctx) => targets(session as WorkspaceId, ctx, things),
				scanSummary: async (args, ctx) => {
					// The session is the workspace; an agent needs Work on the machine.
					const result = await runScan(
						{ ...args, workspace: session as WorkspaceId },
						callerOfPrincipal(principal),
						ctx,
						things,
						keep.value,
					);
					return summarise(session as WorkspaceId, result);
				},
				segments: async (args, ctx) =>
					segmentsFor({ ...args, workspace: session as WorkspaceId }, callerOfPrincipal(principal), ctx, things),
				segment: async (args, ctx) =>
					segmentFor({ ...args, workspace: session as WorkspaceId }, callerOfPrincipal(principal), ctx, things),
				cancel: async ({ scanId }, ctx) => {
					const caller = callerOfPrincipal(principal);
					const workspace = session as WorkspaceId;
					const id = workspaceKey(workspace, scanId);
					const scan = active.get(id);
					if (!scan || scan.ownerKey !== callerKeyOf(caller)) return { cancelled: false };
					const answer = await machineAnswer(things, workspace, scan.machine as ThingId, caller, ctx);
					if (machineAccess(caller, answer) !== "use" || active.get(id) !== scan) return { cancelled: false };
					scan.controller.abort();
					return { cancelled: true };
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal?.kind === "worker" || principal?.kind === "server"
						? allow({ session: principal.kind === "worker" ? principal.session : "server" })
						: deny("daisy: session workers only"),
				),
		},
	);
});
