// Synthetic hosts for the tests and the preview: a map-like rectangle view and a lane-and-card board. No camera library, no
// DOM, no network: the same two shapes a map and Kanban would give `GuideHost`.

import type { Guide, GuideActor, GuideHost } from "./guided.ts";

export const ANN: GuideActor = { key: "person:ann#1", name: "Ann", kind: "person" };
export const ANN_TAB2: GuideActor = { key: "person:ann#2", name: "Ann", kind: "person" };
export const BOB: GuideActor = { key: "person:bob#1", name: "Bob", kind: "person" };
export const AGENT: GuideActor = { key: "agent:pi#1", name: "Pi", kind: "agent" };

let counter = 0;
/** A guide with a fresh id and a rising sequence number per actor. */
export function guide<A>(by: GuideActor, anchor: A, more: Partial<Omit<Guide<A>, "by" | "anchor">> = {}): Guide<A> {
	counter++;
	return { id: `g${counter}`, by, anchor, scope: "map:a.yaml@s1", seq: counter, at: counter, ...more };
}

/** A world rectangle: what a map guide carries. */
export interface Rect {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}
export interface Cam {
	readonly x: number;
	readonly y: number;
	readonly zoom: number;
}

/** A translation-based map view. The followed rectangle fits without stretching, whatever the aspect ratio. */
export function rectView(size: { width: number; height: number }, scope = "map:a.yaml@s1") {
	const view = {
		scope,
		revision: "r1" as string | undefined,
		camera: { x: 0, y: 0, zoom: 1 } as Cam,
		editing: false,
		/** Every reveal and restore, with the cause the host was told. */
		log: [] as string[],
		restorable: true,
		host: undefined as unknown as GuideHost<Rect, Cam, Cam>,
	};
	view.host = {
		scope: () => view.scope,
		revision: () => view.revision,
		resolve: (rect) => {
			if (rect.w <= 0 || rect.h <= 0) {
				return undefined;
			}
			const zoom = Math.min(size.width / rect.w, size.height / rect.h, 4);
			return {
				zoom,
				x: rect.x + rect.w / 2 - size.width / 2 / zoom,
				y: rect.y + rect.h / 2 - size.height / 2 / zoom,
			};
		},
		capture: () => ({ ...view.camera }),
		reveal: (to, { cause }) => {
			view.camera = to;
			view.log.push(`reveal:${cause}`);
		},
		restore: (memory) => {
			if (!view.restorable) {
				return false;
			}
			view.camera = memory;
			view.log.push("restore");
			return true;
		},
		isEditing: () => view.editing,
	};
	return view;
}

/** A lane-and-card scroll target: the anchor is a card id and the target is where it is now. */
export interface CardAnchor {
	readonly card: string;
}
export interface CardAt {
	readonly lane: string;
	readonly index: number;
}
export function boardView(lanes: Record<string, string[]>, scope = "board:b.md@s1") {
	const view = {
		scope,
		lanes,
		scroll: { lane: "todo", index: 0 },
		editing: false,
		log: [] as string[],
		/** When set, `resolve` waits for it: an async lookup. */
		gate: undefined as Promise<void> | undefined,
		signals: [] as AbortSignal[],
		host: undefined as unknown as GuideHost<CardAnchor, CardAt, { lane: string; index: number }>,
	};
	view.host = {
		scope: () => view.scope,
		resolve: ({ card }, signal) => {
			view.signals.push(signal);
			const find = () => {
				for (const [lane, cards] of Object.entries(view.lanes)) {
					const index = cards.indexOf(card);
					if (index >= 0) {
						return { lane, index };
					}
				}
				return undefined;
			};
			return view.gate === undefined ? find() : view.gate.then(find);
		},
		capture: () => ({ ...view.scroll }),
		reveal: (to, { cause }) => {
			view.scroll = { ...to };
			view.log.push(`reveal:${cause}`);
		},
		restore: (memory) => {
			view.scroll = { ...memory };
			view.log.push("restore");
			return true;
		},
		isEditing: () => view.editing,
	};
	return view;
}
