// The reactive-push plumbing for the live Board pane (PR4), kept pure and unit-testable without a server, SQLite, a
// live board, or any Chord type. The server owns one `SnapshotHub` for the plugin's life: each open Board pane is a
// SUBSCRIBER on it (one per session, keyed by the project channel it resolved to), and the deliver-back reconcile loop
// PUBLISHES a fresh snapshot per viewed channel every cycle (and on every doorbell event). A snapshot is pushed to a
// subscriber only when it actually changed (see `sameProjectTasks`), so an unchanged board sends nothing.
//
// Two responsibilities, both tested directly here:
//   1. Subscribed-channel tracking — `viewedChannels()` is exactly the set of channels any pane currently shows, so
//      the loop polls ONLY those (an idle Pi with no open pane costs nothing extra). `add` returns an unsubscribe the
//      Chord `follow` detach calls when the pane closes.
//   2. Snapshot diffing — `publish` builds each subscriber's snapshot (per-session, since `isMine` depends on the
//      session's board profile) and notifies it only when `sameProjectTasks` says the value changed.

import type { ProjectTaskRow, ProjectTasksResult } from "./view.ts";

/** A subscriber on the hub: one open Board pane for `session`, following the board of its resolved `channel`. */
export interface BoardSubscriber {
	/** The pane's session (the hold's param); its snapshots carry its own `isMine`. */
	readonly session: string;
	/** The project channel this pane resolved to (`<base>/<slug>` in per-project mode, else the fallback). */
	readonly channel: string;
	/** The session's resolved Roam project name, `null` for a scratch session or in flat mode. */
	readonly project: string | null;
	/** This session's board profile (`<prefix>/<session>`), used to decide which rows are `isMine`. */
	readonly profile: string;
	/** Pushes a changed snapshot to the pane (wired to the Chord `follow` observer's `advance` in the server). */
	readonly notify: (snapshot: ProjectTasksResult) => void;
	/** The last snapshot pushed to this subscriber; `undefined` until the first publish, used to suppress no-ops. */
	last: ProjectTasksResult | undefined;
}

/** Whether two task rows are value-equal across every field the pane draws. */
export function sameProjectTaskRow(a: ProjectTaskRow, b: ProjectTaskRow): boolean {
	return (
		a.id === b.id &&
		a.channel === b.channel &&
		a.text === b.text &&
		a.state === b.state &&
		a.bot === b.bot &&
		a.claimUntil === b.claimUntil &&
		a.resultSnippet === b.resultSnippet &&
		a.createdAt === b.createdAt &&
		a.isMine === b.isMine
	);
}

/**
 * Whether two project-board snapshots are value-equal: the same channel, project, task count, and every row equal in
 * order. Either side `undefined` counts equal only when both are. Used to decide whether a freshly built snapshot is
 * worth pushing to a subscriber, so an unchanged board (the common case while nothing moves) sends nothing.
 */
export function sameProjectTasks(a: ProjectTasksResult | undefined, b: ProjectTasksResult | undefined): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined) return false;
	if (a.channel !== b.channel || a.project !== b.project) return false;
	if (a.tasks.length !== b.tasks.length) return false;
	for (let i = 0; i < a.tasks.length; i++) {
		if (!sameProjectTaskRow(a.tasks[i], b.tasks[i])) return false;
	}
	return true;
}

/**
 * The in-memory registry of open Board panes and the channels they watch. Lives for the plugin's life in the server
 * facet; both the serve handler (which adds/removes subscribers) and the reconcile loop (which publishes) share the
 * one instance. Not Chord-reactive itself: it bridges a plain mutable snapshot into each pane's `follow` member.
 */
export class SnapshotHub {
	readonly #subscribers = new Set<BoardSubscriber>();

	/** Registers a subscriber (a just-opened pane); returns an idempotent unsubscribe for its `follow` detach. */
	add(subscriber: BoardSubscriber): () => void {
		this.#subscribers.add(subscriber);
		return () => {
			this.#subscribers.delete(subscriber);
		};
	}

	/** The distinct channels at least one open pane currently watches — exactly what the loop should poll. */
	viewedChannels(): string[] {
		const channels = new Set<string>();
		for (const sub of this.#subscribers) channels.add(sub.channel);
		return [...channels];
	}

	/** The subscribers watching `channel` (a snapshot array, safe to iterate while callers mutate the hub). */
	subscribersOf(channel: string): BoardSubscriber[] {
		const out: BoardSubscriber[] = [];
		for (const sub of this.#subscribers) {
			if (sub.channel === channel) out.push(sub);
		}
		return out;
	}

	/** Whether any pane is currently open on any channel. */
	get size(): number {
		return this.#subscribers.size;
	}

	/**
	 * Builds and pushes a fresh snapshot to every subscriber on `channel`. `build` is called once per subscriber (so
	 * each gets its own `isMine` from its profile); the result is pushed only when `sameProjectTasks` says it changed
	 * from that subscriber's last. Returns how many subscribers were actually notified (0 when nothing changed).
	 */
	publish(channel: string, build: (subscriber: BoardSubscriber) => ProjectTasksResult): number {
		let notified = 0;
		for (const sub of this.subscribersOf(channel)) {
			const next = build(sub);
			if (sameProjectTasks(sub.last, next)) continue;
			sub.last = next;
			sub.notify(next);
			notified++;
		}
		return notified;
	}
}
