// Guided navigation: another viewer offers a place, the local view may take it, and one step brings the person back.
//
// Adapted from pasevin/kurowire v0.16.1 (869974225e197ad592db5c8f6eea120a32da1650), MIT. Original files: grid/view.ts,
// grid/guided.ts and grid/kept-card.ts. The full notice is in shared/kurowire-MIT.txt.
//
// Kept from the original: a guide is offered, shown or declined, and what was moved from is remembered once, so that "Back"
// returns to where the person was themselves even if they were moved twice (`Before` in grid/guided.ts). The place the
// person came from may be gone by then, which is told rather than assumed (`back` in `useMoves`). Typing in a field that has
// gone out of sight brings the person back to it (`useKeptCard`).
//
// Changed: the grid's sectors, cards, crews and Scene are replaced by an opaque anchor, a scope and a revision, and by
// callbacks that resolve it, capture the local position, reveal a target and restore. There is no `useTouched` (document-wide
// input tracking), no `PATIENCE` (frame polling: `resolve` may be async instead), no `whyNot` (the page is not asked whether
// the person looks elsewhere), and no automatic move for somebody who "waits": only an explicit Follow moves the view by
// itself. Everything is local to one view; the caller owns identity, authorisation, transport and timeouts.

/** Who offered a guide. `key` is stable for one view of one person or agent: two tabs of a person have two keys. */
export interface GuideActor {
	readonly key: string;
	readonly name: string;
	readonly kind: "person" | "agent";
}

/** A place somebody offers. A later guide of the same actor is a new guide with a new `id` and a higher `seq`. */
export interface Guide<A> {
	readonly id: string;
	readonly by: GuideActor;
	/** Opaque to this module: a world rectangle, a card id, a path. The caller resolves it. */
	readonly anchor: A;
	/** The resource and session it belongs to. A guide for another scope is dropped. */
	readonly scope: string;
	/** The revision of the resource the anchor was made against; `undefined`: not revision-bound. */
	readonly revision?: string | undefined;
	/** Order within one actor. A guide at or below the last one seen from that actor is ignored. */
	readonly seq: number;
	/** When it was made (ms): the later of two simultaneous offers is the one kept. */
	readonly at: number;
	/** After this (ms) it is no longer offered. There is no timer: it is checked as the guide is received or shown. */
	readonly expiresAt?: number | undefined;
	/** What it is about, in a few words, as the actor wants it shown. Not trusted markup. */
	readonly label?: string | undefined;
}

/** Why the controller moved, as the caller's `reveal` hears it: it labels the update so it is never echoed as local. */
export type RevealCause = "show" | "follow";

/** What the controller asks of the caller. All of it is local to one view. */
export interface GuideHost<A, R = A, M = unknown> {
	/** The resource and session this view shows now. */
	scope(): string;
	/** The revision this view shows now; `undefined`: nothing is bound to one. */
	revision?(): string | undefined;
	/**
	 * Finds what the anchor is here: a rectangle, a lane and card, an element. `undefined`: it is gone or was never there.
	 * It may be async. An answer that arrives after the view moved on (another guide, scope, reset) is ignored. Honour `signal`.
	 */
	resolve(anchor: A, signal: AbortSignal): R | undefined | Promise<R | undefined>;
	/** Where the person is: a camera, a scroll offset. Called just before the first reveal of a series. */
	capture(): M | undefined;
	/**
	 * Moves the view. It must not move focus, select, open an editor or write content. Label the resulting update as
	 * `cause` so that it does not count as local navigation (or call `navigated()` only for manual input).
	 */
	reveal(target: R, how: { readonly cause: RevealCause; readonly guide: Guide<A> }): void;
	/** Puts the view back as `capture` saw it. `false`: that is no longer possible. */
	restore(memory: M): boolean | undefined;
	/** Whether a field is being edited. A guide is then offered, not followed. */
	isEditing?(): boolean;
	now?(): number;
	/** What makes two anchors the same place, for deduplication. Default: JSON. */
	keyOf?(anchor: A): string;
}

/** What was said about the last thing that happened, for a polite status line. */
export interface GuideStatus {
	readonly kind: "revealed" | "invalid" | "editing" | "returned" | "unavailable";
	readonly guideId: string | undefined;
}

export interface GuideState<A> {
	/** The guide offered and not shown, dismissed or replaced. `reason`: why it was not followed. */
	readonly offer: { readonly guide: Guide<A>; readonly reason?: "editing" } | undefined;
	/** Whose guides move this view by themselves, until the person navigates. */
	readonly following: GuideActor | undefined;
	/** The one reversible jump: who moved the view. */
	readonly back: { readonly by: GuideActor; readonly guideId: string } | undefined;
	readonly status: GuideStatus | undefined;
}

/** Why `receive` did not offer or show a guide. */
export type Dropped =
	| "disposed"
	| "own"
	| "scope"
	| "revision"
	| "expired"
	| "duplicate"
	| "out-of-order"
	| "dismissed"
	| "superseded"
	| "invalid"
	| "stale";
export type Received = "offered" | "followed" | { readonly dropped: Dropped };

export interface GuidedNavigationOptions {
	/** This view's own actor key: its own guides are ignored. */
	readonly self?: string;
	/** How many dismissed or shown guide ids are remembered. Default 32. */
	readonly remember?: number;
	/** How many actors' last sequence numbers are remembered. Default 64. */
	readonly actors?: number;
}

export interface GuidedNavigation<A> {
	getState(): GuideState<A>;
	subscribe(listener: () => void): () => void;
	/** A guide arrived: offered, or shown at once if its actor is followed. */
	receive(guide: Guide<A>): Received | Promise<Received>;
	/** The person pressed Show: reveals the offer. */
	show(): Dropped | "shown" | "editing" | Promise<Dropped | "shown" | "editing">;
	/** The person pressed Follow. With the actor's offer open it is shown now. */
	follow(actor: GuideActor): void;
	stopFollowing(): void;
	/** The person pressed Back. `false`: there was nothing to go back to, or it can't be restored. */
	back(): boolean;
	/** The person dismissed the offer, for this view only. */
	dismiss(): void;
	/** Put the Back memory away without restoring. */
	forgetBack(): void;
	/** The person navigated by hand: ends Follow and lets the next jump remember a new place. */
	navigated(): void;
	/** A field was typed in out of sight of the person: takes them back, if they were moved. */
	editingOutOfSight(): boolean;
	/** The actor withdrew a guide, or access was revoked: gone at once. */
	revoke(id: string): void;
	/** The actor left: its offer is gone and following it stops. */
	peerGone(actorKey: string): void;
	/** Scope or revision may have changed: checks the offer, Follow and Back against `host`. */
	sync(): void;
	/** Reconnect, session switch or a lost permission: no Follow, no offer, no Back. Nothing resumes by itself. */
	reset(): void;
	isDisposed(): boolean;
	dispose(): void;
}

const EMPTY: GuideState<never> = { offer: undefined, following: undefined, back: undefined, status: undefined };

/** Whether `a` is a later offer than `b`: by time, then by actor and id so every view picks the same one. */
const isLater = <A>(a: Guide<A>, b: Guide<A>): boolean =>
	a.at !== b.at ? a.at > b.at : a.by.key !== b.by.key ? a.by.key > b.by.key : a.id > b.id;

/** A bounded set that forgets the oldest. */
function remembering<T>(limit: number) {
	const seen = new Set<T>();
	return {
		has: (item: T) => seen.has(item),
		add(item: T) {
			seen.delete(item);
			seen.add(item);
			if (seen.size > limit) {
				seen.delete(seen.values().next().value as T);
			}
		},
		clear: () => seen.clear(),
	};
}

const isThenable = <T>(value: T | Promise<T>): value is Promise<T> =>
	typeof (value as { then?: unknown } | null)?.then === "function";

interface Held<M> {
	readonly memory: M;
	readonly scope: string;
	readonly by: GuideActor;
	readonly guideId: string;
	/** Whether the person navigated since: the next jump then remembers a new place. */
	touched: boolean;
}

export function createGuidedNavigation<A, R = A, M = unknown>(
	host: GuideHost<A, R, M>,
	options: GuidedNavigationOptions = {},
): GuidedNavigation<A> {
	const { self, remember = 32, actors = 64 } = options;
	const now = () => host.now?.() ?? Date.now();
	const keyOf = (anchor: A) => host.keyOf?.(anchor) ?? JSON.stringify(anchor);
	const listeners = new Set<() => void>();
	let state: GuideState<A> = EMPTY;
	let held: Held<M> | undefined;
	let disposed = false;
	/** Each resolution takes a ticket; only the newest may act. */
	let ticket = 0;
	let pending: { controller: AbortController; guide: Guide<A> } | undefined;
	let revealing = false;
	/** The scope Follow began in: it ends with it. */
	let followScope = "";
	/** Dismissed and shown guides, so that a repeat is not offered again. */
	const done = remembering<string>(remember);
	/** The last sequence number of each actor, and the place it last had applied. */
	const lastSeq = new Map<string, number>();
	const lastApplied = new Map<string, string>();

	const set = (next: Partial<GuideState<A>>) => {
		state = { ...state, ...next };
		for (const listener of [...listeners]) {
			listener();
		}
	};
	const cancel = () => {
		ticket++;
		const previous = pending;
		pending = undefined;
		previous?.controller.abort();
	};
	const stamp = (actor: string, seq: number) => {
		lastSeq.delete(actor);
		lastSeq.set(actor, seq);
		if (lastSeq.size > actors) {
			const [oldest] = lastSeq.keys();
			if (oldest !== undefined) {
				lastSeq.delete(oldest);
				lastApplied.delete(oldest);
			}
		}
	};
	/** Why a guide no longer applies to this view as it is now. */
	const staleness = (guide: Guide<A>): Dropped | undefined => {
		if (guide.scope !== host.scope()) {
			return "scope";
		}
		const mine = host.revision?.();
		if (guide.revision !== undefined && mine !== undefined && guide.revision !== mine) {
			return "revision";
		}
		return guide.expiresAt !== undefined && guide.expiresAt <= now() ? "expired" : undefined;
	};

	/** Resolves and reveals `guide`. Sync when `resolve` is. */
	const run = (
		guide: Guide<A>,
		cause: RevealCause,
	): "shown" | "editing" | Dropped | Promise<"shown" | "editing" | Dropped> => {
		cancel();
		const mine = ticket;
		const controller = new AbortController();
		pending = { controller, guide };
		const finish = (target: R | undefined): "shown" | "editing" | Dropped => {
			if (disposed || mine !== ticket) {
				return "stale";
			}
			pending = undefined;
			const why = staleness(guide);
			if (why !== undefined) {
				set({ offer: state.offer?.guide.id === guide.id ? undefined : state.offer });
				return why;
			}
			if (target === undefined) {
				set({
					offer: state.offer?.guide.id === guide.id ? undefined : state.offer,
					status: { kind: "invalid", guideId: guide.id },
				});
				done.add(guide.id);
				return "invalid";
			}
			if (cause === "follow" && host.isEditing?.() === true) {
				// A field is being edited: the guide waits to be offered, nothing moves.
				set({ offer: { guide, reason: "editing" }, status: { kind: "editing", guideId: guide.id } });
				return "editing";
			}
			// The first jump of a series remembers where the person was; later ones keep that, unless they navigated since.
			const keep = held !== undefined && !held.touched && held.scope === host.scope();
			if (!keep) {
				const memory = host.capture();
				held =
					memory === undefined
						? undefined
						: { memory, scope: guide.scope, by: guide.by, guideId: guide.id, touched: false };
			} else if (held) {
				held = { ...held, by: guide.by, guideId: guide.id };
			}
			revealing = true;
			try {
				host.reveal(target, { cause, guide });
			} finally {
				revealing = false;
			}
			done.add(guide.id);
			lastApplied.set(guide.by.key, `${guide.scope}\n${guide.revision ?? ""}\n${keyOf(guide.anchor)}`);
			set({
				offer: state.offer?.guide.id === guide.id ? undefined : state.offer,
				back: held === undefined ? undefined : { by: held.by, guideId: held.guideId },
				status: { kind: "revealed", guideId: guide.id },
			});
			return "shown";
		};
		let target: R | undefined | Promise<R | undefined>;
		try {
			target = host.resolve(guide.anchor, controller.signal);
		} catch {
			target = undefined;
		}
		return isThenable(target) ? target.then(finish, () => finish(undefined)) : finish(target);
	};

	const api: GuidedNavigation<A> = {
		getState: () => state,
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		receive(guide) {
			if (disposed) {
				return { dropped: "disposed" };
			}
			if (self !== undefined && guide.by.key === self) {
				return { dropped: "own" };
			}
			if (done.has(guide.id) || state.offer?.guide.id === guide.id || pending?.guide.id === guide.id) {
				return { dropped: "duplicate" };
			}
			const last = lastSeq.get(guide.by.key);
			if (last !== undefined && guide.seq <= last) {
				return { dropped: "out-of-order" };
			}
			const why = staleness(guide);
			if (why !== undefined) {
				return { dropped: why };
			}
			stamp(guide.by.key, guide.seq);
			if (state.following?.key === guide.by.key) {
				const place = `${guide.scope}\n${guide.revision ?? ""}\n${keyOf(guide.anchor)}`;
				if (lastApplied.get(guide.by.key) === place) {
					// The newest position is already visible. Do not let an older resolve move away from it.
					if (pending?.guide.by.key === guide.by.key) cancel();
					if (state.offer?.guide.by.key === guide.by.key) set({ offer: undefined, status: undefined });
					done.add(guide.id);
					return { dropped: "duplicate" };
				}
				const result = run(guide, "follow");
				const toReceived = (outcome: Dropped | "shown" | "editing"): Received =>
					outcome === "shown" ? "followed" : outcome === "editing" ? "offered" : { dropped: outcome };
				return isThenable(result) ? result.then(toReceived) : toReceived(result);
			}
			const offered = state.offer?.guide;
			if (offered !== undefined && !isLater(guide, offered)) {
				return { dropped: "superseded" };
			}
			// An accepted new offer supersedes a move that has not finished resolving yet.
			if (pending) cancel();
			set({ offer: { guide }, status: undefined });
			return "offered";
		},
		show() {
			const guide = state.offer?.guide;
			if (disposed || guide === undefined) {
				return disposed ? "disposed" : "stale";
			}
			return run(guide, "show");
		},
		follow(actor) {
			if (disposed) {
				return;
			}
			if (state.following?.key !== actor.key && pending) cancel();
			followScope = host.scope();
			set({ following: actor });
			const guide = state.offer?.guide;
			if (guide?.by.key === actor.key) {
				void run(guide, "follow");
			}
		},
		stopFollowing() {
			if (state.following !== undefined) {
				cancel();
				set({ following: undefined });
			}
		},
		back() {
			const memory = held;
			if (disposed || memory === undefined) {
				return false;
			}
			cancel();
			held = undefined;
			const isThere = memory.scope === host.scope() && host.restore(memory.memory) !== false;
			set({
				back: undefined,
				following: undefined,
				status: { kind: isThere ? "returned" : "unavailable", guideId: memory.guideId },
			});
			return isThere;
		},
		dismiss() {
			const guide = state.offer?.guide;
			if (guide !== undefined) {
				cancel();
				done.add(guide.id);
				set({ offer: undefined, status: undefined });
			}
		},
		forgetBack() {
			held = undefined;
			if (state.back !== undefined) {
				set({ back: undefined });
			}
		},
		navigated() {
			// Our own reveal is not the person's hand.
			if (disposed || revealing) {
				return;
			}
			if (held !== undefined) {
				held.touched = true;
			}
			if (pending) cancel();
			api.stopFollowing();
		},
		editingOutOfSight() {
			return held !== undefined ? api.back() : false;
		},
		revoke(id) {
			done.add(id);
			if (pending?.guide.id === id) cancel();
			if (state.offer?.guide.id === id) {
				set({ offer: undefined });
			}
		},
		peerGone(actorKey) {
			lastSeq.delete(actorKey);
			lastApplied.delete(actorKey);
			const gone = state.following?.key === actorKey;
			const offered = state.offer?.guide.by.key === actorKey;
			if (pending?.guide.by.key === actorKey || gone) cancel();
			if (gone || offered) {
				set({
					...(gone ? { following: undefined } : {}),
					...(offered ? { offer: undefined } : {}),
				});
			}
		},
		sync() {
			if (disposed) {
				return;
			}
			const next: { -readonly [K in keyof GuideState<A>]?: GuideState<A>[K] } = {};
			if (pending && staleness(pending.guide) !== undefined) cancel();
			const offered = state.offer?.guide;
			if (offered !== undefined && staleness(offered) !== undefined) {
				next.offer = undefined;
			}
			if (held !== undefined && held.scope !== host.scope()) {
				held = undefined;
				next.back = undefined;
			}
			if (state.following !== undefined && followScope !== host.scope()) {
				next.following = undefined;
			}
			if (Object.keys(next).length > 0) {
				cancel();
				set(next);
			}
		},
		reset() {
			if (disposed) {
				return;
			}
			cancel();
			held = undefined;
			done.clear();
			lastSeq.clear();
			lastApplied.clear();
			state = EMPTY;
			for (const listener of [...listeners]) {
				listener();
			}
		},
		isDisposed: () => disposed,
		dispose() {
			if (disposed) {
				return;
			}
			cancel();
			disposed = true;
			held = undefined;
			listeners.clear();
			state = EMPTY;
		},
	};
	return api;
}
