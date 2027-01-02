import { invalidWire } from "./wire.ts";

type State = {
	readonly depth: number;
	code: number;
	child: number;
	branches?: Map<number, number>;
	fallback: number;
	matched: boolean;
};

export type LiteralCursor = {
	push(text: string): void;
	readonly end: number;
	readonly safeThrough: number;
};

const stateAt = (depth: number): State => ({ depth, code: -1, child: 0, fallback: 0, matched: false });

function childOf(state: State, code: number): number | undefined {
	return state.code === code ? state.child : state.branches?.get(code);
}

/** A shared literal trie with failure links. Its input is Projection's bounded, fixed credential set. */
export class LiteralBoundary {
	readonly #states: State[] = [stateAt(0)];
	#starts: RegExp | undefined;

	constructor(values: readonly string[]) {
		const states = this.#states;
		for (const value of values) {
			let at = 0;
			for (let index = 0; index < value.length; index++) {
				const code = value.charCodeAt(index);
				const state = states[at]!;
				let next = childOf(state, code);
				if (next === undefined) {
					next = states.length;
					if (state.child === 0) {
						state.code = code;
						state.child = next;
					} else {
						// Most credential positions have just one edge. Allocate a map only at a branch.
						state.branches ??= new Map();
						state.branches.set(code, next);
					}
					states.push(stateAt(state.depth + 1));
				}
				at = next;
			}
			if (at !== 0) states[at]!.matched = true;
		}
		const root = states[0]!;
		if (root.child === 0) return;
		// Skip ordinary text in one native search instead of visiting the trie root for every code unit.
		const starts = [root.code, ...(root.branches?.keys() ?? [])];
		this.#starts = new RegExp(`[${starts.map((code) => `\\u${code.toString(16).padStart(4, "0")}`).join("")}]`, "g");
		const queue = [root.child, ...(root.branches?.values() ?? [])];
		const link = (fallback: number, code: number, childIndex: number) => {
			const child = states[childIndex]!;
			child.fallback = this.#advance(fallback, code);
			child.matched ||= states[child.fallback]!.matched;
			queue.push(childIndex);
		};
		for (let index = 0; index < queue.length; index++) {
			const parent = states[queue[index]!]!;
			if (parent.child) link(parent.fallback, parent.code, parent.child);
			if (parent.branches) for (const [code, child] of parent.branches) link(parent.fallback, code, child);
		}
	}

	#advance(start: number, code: number): number {
		let at = start;
		for (;;) {
			const state = this.#states[at]!;
			const child = childOf(state, code);
			if (child !== undefined) return child;
			if (at === 0) return 0;
			at = state.fallback;
		}
	}

	cursor(): LiteralCursor {
		const matcher = this;
		let at = 0;
		let end = 0;
		return {
			push(text) {
				const starts = matcher.#starts;
				for (let index = 0; starts && index < text.length; index++) {
					if (at === 0) {
						starts.lastIndex = index;
						const first = starts.exec(text);
						if (!first) break;
						index = first.index;
					}
					at = matcher.#advance(at, text.charCodeAt(index));
					if (matcher.#states[at]!.matched) throw invalidWire();
				}
				end += text.length;
			},
			get end() {
				return end;
			},
			get safeThrough() {
				// The longest suffix that is still a prefix starts earliest among all pending matches.
				return end - matcher.#states[at]!.depth;
			},
		};
	}
}
