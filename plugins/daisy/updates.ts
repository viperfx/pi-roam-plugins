// Pure update scheduling for `rcarmo.daisy`: who wants live updates, how often a
// remote machine is polled, and how failures back off. The server owns the timers
// and watchers; this module owns the arithmetic so it can be tested without either.
//
// Model: viewers (panes) hold a lease on a watch key (machine + root + scan
// options). One lease set per key drives exactly one watcher (This device) or one
// poller (remote), however many people are looking. Leases expire unless renewed,
// so a closed or hidden pane stops costing scans.

export interface WatchOptions {
	readonly depth: number;
	readonly ignoreDefaults: boolean;
	readonly extraIgnores: readonly string[];
	readonly oneFileSystem: boolean;
	readonly gitignore: boolean;
	readonly includePiFiles: boolean;
}

/** Identity of one shared scan stream: same machine, root and options share scans. */
export function watchKey(machine: string, root: string, options: WatchOptions): string {
	return JSON.stringify([
		machine,
		root,
		options.depth,
		options.ignoreDefaults,
		[...options.extraIgnores].sort(),
		options.oneFileSystem,
		options.gitignore,
		options.includePiFiles,
	]);
}

/** Namespace an internal key without changing the raw request key used by the pane. */
export function workspaceKey(workspace: string, key: string): string {
	return JSON.stringify([workspace, key]);
}

/** How long a viewer's lease lasts without renewal. */
export const LEASE_MS = 45_000;
/** How often an open, visible pane renews its lease. */
export const LEASE_RENEW_MS = 15_000;
/** Local watch events are coalesced for this long before a rescan. */
export const WATCH_DEBOUNCE_MS = 2_000;
/** A watched local root still rescans at most this often (watch can miss events). */
export const WATCH_SAFETY_POLL_MS = 5 * 60_000;
/** Poll intervals a viewer may ask for, in seconds (0 = no polling). */
export const POLL_CHOICES = [0, 15, 30, 60, 120, 300] as const;

export function clampPollSeconds(seconds: number | undefined): number {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return 0;
	const wanted = Math.floor(seconds);
	let best: number = POLL_CHOICES[1];
	for (const choice of POLL_CHOICES.slice(1)) {
		if (Math.abs(choice - wanted) < Math.abs(best - wanted)) best = choice;
	}
	return best;
}

/**
 * Delay before the next poll: the shortest interval any viewer asked for, doubled
 * per consecutive failure up to a 15-minute ceiling. `undefined` means do not poll
 * (nobody asked, or no live leases).
 */
export function nextPollDelayMs(args: {
	readonly requestedSeconds: readonly number[];
	readonly consecutiveFailures: number;
	readonly liveLeases: number;
}): number | undefined {
	if (args.liveLeases <= 0) return undefined;
	const wanted = args.requestedSeconds.map(clampPollSeconds).filter((seconds) => seconds > 0);
	if (wanted.length === 0) return undefined;
	const base = Math.min(...wanted) * 1000;
	const failures = Math.max(0, Math.floor(args.consecutiveFailures));
	return Math.min(15 * 60_000, base * 2 ** Math.min(failures, 6));
}

/** A lease is live until it expires; hidden panes stop renewing and lapse. */
export function leaseLive(expiresAtMs: number, nowMs: number): boolean {
	return expiresAtMs > nowMs;
}

/**
 * Whether a watch event should schedule a rescan now, later (debounce), or not at
 * all (a scan is already running — the change folds into the next cycle).
 */
export function watchDecision(args: {
	readonly nowMs: number;
	readonly lastEventMs: number;
	readonly scanRunning: boolean;
	readonly liveLeases: number;
}): "rescan" | "debounce" | "skip" {
	if (args.liveLeases <= 0 || args.scanRunning) return "skip";
	return args.nowMs - args.lastEventMs >= WATCH_DEBOUNCE_MS ? "rescan" : "debounce";
}

/** Freshness wording state for a snapshot, shared by pane badges and agent tools. */
export type Freshness = "live" | "polling" | "stale" | "manual";

export function freshness(args: {
	readonly scannedAtMs: number;
	readonly nowMs: number;
	readonly watching: boolean;
	readonly pollSeconds: number;
	readonly lastErrorAtMs?: number | undefined;
}): Freshness {
	const age = args.nowMs - args.scannedAtMs;
	if (args.lastErrorAtMs !== undefined && args.lastErrorAtMs > args.scannedAtMs) return "stale";
	if (args.watching) return age <= WATCH_SAFETY_POLL_MS ? "live" : "stale";
	if (args.pollSeconds > 0) return age <= args.pollSeconds * 2500 ? "polling" : "stale";
	return "manual";
}

/** A bounded native watch startup. Keep ownership until the post-open grant check succeeds. */
export async function acquireWatch<T>(
	open: () => Promise<T>,
	mayKeep: () => Promise<boolean>,
	close: (watch: T) => Promise<void>,
	signal: AbortSignal,
): Promise<(() => Promise<void>) | undefined> {
	signal.throwIfAborted();
	let release: (() => Promise<void>) | undefined;
	let handedOff = false;
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => {
			if (!handedOff) void release?.();
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
	const opening = (async () => {
		const watch = await open();
		let closed: Promise<void> | undefined;
		const stop = () => {
			closed ??= Promise.resolve()
				.then(() => close(watch))
				.catch(() => {});
			return closed;
		};
		release = stop;
		try {
			signal.throwIfAborted();
			if (!(await mayKeep())) return undefined;
			signal.throwIfAborted();
			handedOff = true;
			return stop;
		} finally {
			if (!handedOff) await stop();
		}
	})();
	try {
		return await Promise.race([opening, aborted]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}
