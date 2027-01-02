// Pure ordering logic for the model-order list: models ranked least to most
// powerful, so index 0 is the least powerful model and the natural fallback.
// Facet-free and host-free: the web component in `model-order.tsx` renders and
// announces, consumers own storage, permissions and what the order means.

/** One model in an ordered list. `id` is the stable identity `onChange` reports. */
export type ModelOrderItem = {
	readonly id: string;
	readonly label: string;
	/** Provider or account the model comes from, shown under the label. */
	readonly provider?: string | undefined;
	/** Short price summary the consumer formatted, e.g. "$0.30 / $1.20 per 1M". */
	readonly priceHint?: string | undefined;
	/** Short capability summary, e.g. "Reasoning · 200k context". */
	readonly capabilityHint?: string | undefined;
	/** Short marker the consumer wants on this row, e.g. "Unavailable". */
	readonly badge?: string | undefined;
	/**
	 * Optional tier this row belongs to, e.g. "Standard" in a least/standard/most
	 * routing scheme. The component only displays it; tiering is the consumer's.
	 */
	readonly tierLabel?: string | undefined;
};

/** The ids of `items`, in order, deduplicated by first occurrence. */
export function modelOrderIds(items: readonly ModelOrderItem[]): string[] {
	const seen = new Set<string>();
	const ids: string[] = [];
	for (const item of items) {
		if (!item.id || seen.has(item.id)) continue;
		seen.add(item.id);
		ids.push(item.id);
	}
	return ids;
}

/**
 * `ids` with the entry at `from` moved to `to` (both clamped into range).
 * Returns the original array unchanged when the move is a no-op or either
 * index is not a finite number, so callers can skip saving and announcing.
 */
export function reorderModelIds(ids: readonly string[], from: number, to: number): readonly string[] {
	if (!Number.isFinite(from) || !Number.isFinite(to) || ids.length < 2) return ids;
	const start = Math.min(ids.length - 1, Math.max(0, Math.trunc(from)));
	const end = Math.min(ids.length - 1, Math.max(0, Math.trunc(to)));
	if (start === end) return ids;
	const next = [...ids];
	const [moved] = next.splice(start, 1);
	next.splice(end, 0, moved!);
	return next;
}

/** `ids` with `id` moved by `delta` places (negative is towards least powerful). No-op: original array. */
export function moveModelId(ids: readonly string[], id: string, delta: number): readonly string[] {
	const from = ids.indexOf(id);
	if (from === -1 || !Number.isFinite(delta)) return ids;
	return reorderModelIds(ids, from, from + Math.trunc(delta));
}

/** `ids` with `id` moved to `to` (clamped). No-op or unknown id: original array. */
export function moveModelIdTo(ids: readonly string[], id: string, to: number): readonly string[] {
	const from = ids.indexOf(id);
	if (from === -1) return ids;
	return reorderModelIds(ids, from, to);
}

/**
 * A saved order reconciled with the models available now: saved ids that are
 * still available keep their rank, ids no longer available drop out, and
 * newly available ids append in `availableIds` order (most powerful end),
 * so a new model never silently becomes the fallback. Duplicates in either
 * list collapse to their first occurrence.
 */
export function reconcileModelOrder(savedIds: readonly string[], availableIds: readonly string[]): string[] {
	const available = new Set(availableIds.filter(Boolean));
	const seen = new Set<string>();
	const next: string[] = [];
	for (const id of savedIds) {
		if (!available.has(id) || seen.has(id)) continue;
		seen.add(id);
		next.push(id);
	}
	for (const id of availableIds) {
		if (!id || seen.has(id)) continue;
		seen.add(id);
		next.push(id);
	}
	return next;
}

/**
 * Where a dragged row would land: the index in a list of `midpoints.length`
 * rows whose vertical midpoints (in the same coordinate space as `pointerY`)
 * the pointer has passed. Pure geometry, so drag behaviour is testable
 * without a DOM; the component supplies the measured midpoints.
 */
export function dropIndexForPointer(midpoints: readonly number[], pointerY: number): number {
	if (!Number.isFinite(pointerY) || midpoints.length === 0) return 0;
	let index = 0;
	for (const midpoint of midpoints) {
		if (pointerY > midpoint) index += 1;
	}
	// Insertion index: may equal midpoints.length (below every row = last place).
	return Math.min(midpoints.length, index);
}

/** Whether two orders name the same ids in the same rank. */
export function sameModelOrder(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}
