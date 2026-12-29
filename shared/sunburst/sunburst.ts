// Pure sunburst (partition) layout: tree data in, arc segments out. No host, DOM or
// request imports, so any facet can test or reuse it.
//
// Provenance: adapted from rcarmo/daisy (MIT, © Rui Carmo) at
// 011ae038cccc00defc0875079e435082452267f1 — `public/sunburst.js` (partition layout,
// annular arc paths and click-to-zoom navigation)
// and `src/types.ts` (the node shape). Rewritten as a reusable component API: the
// caller owns data, labels, permissions and actions.

/** One node of the tree a sunburst draws. `size` is the node's whole weight. */
export interface SunburstNode {
	readonly name: string;
	readonly size: number;
	readonly children?: readonly SunburstNode[] | undefined;
	/** Caller-defined class, e.g. "dir" | "file" | "link". Carried through untouched. */
	readonly kind?: string | undefined;
	/** Caller-defined identity (e.g. a path), echoed back in callbacks. */
	readonly id?: string | undefined;
}

/** One laid-out annular segment, in degrees clockwise from twelve o'clock. */
export interface SunburstSegment {
	readonly node: SunburstNode;
	/** Ancestors from the layout root (exclusive) to this node (inclusive). */
	readonly path: readonly SunburstNode[];
	readonly depth: number;
	readonly startAngle: number;
	readonly endAngle: number;
	/** Share of the layout root, 0..1. */
	readonly fraction: number;
}

export interface SunburstLayoutOptions {
	/** Rings to draw below the root. Default 6. */
	readonly maxDepth?: number | undefined;
	/** Segments narrower than this (degrees) are dropped. Default 0.35. */
	readonly minAngle?: number | undefined;
}

/**
 * Partition layout: each node's children share its angle in proportion to `size`,
 * largest first. A child whose size exceeds the parent's remaining weight is clamped;
 * leftover weight (the parent's own remainder) stays empty so shares stay honest.
 */
export function layoutSunburst(root: SunburstNode, options: SunburstLayoutOptions = {}): SunburstSegment[] {
	const maxDepth = Math.max(1, Math.floor(options.maxDepth ?? 6));
	const minAngle = options.minAngle ?? 0.35;
	const segments: SunburstSegment[] = [];
	const total = Math.max(0, root.size);
	if (total <= 0) return segments;

	const walk = (node: SunburstNode, path: readonly SunburstNode[], depth: number, start: number, end: number) => {
		if (depth > maxDepth) return;
		const children = [...(node.children ?? [])].filter((child) => child.size > 0).sort((a, b) => b.size - a.size);
		if (children.length === 0) return;
		const span = end - start;
		const weight = Math.max(node.size, 0);
		let cursor = start;
		for (const child of children) {
			const share = weight > 0 ? Math.min(child.size, weight) / weight : 0;
			const childEnd = Math.min(end, cursor + span * share);
			if (childEnd - cursor >= minAngle) {
				const childPath = [...path, child];
				segments.push({
					node: child,
					path: childPath,
					depth,
					startAngle: cursor,
					endAngle: childEnd,
					fraction: Math.min(child.size, total) / total,
				});
				walk(child, childPath, depth + 1, cursor, childEnd);
			}
			cursor = childEnd;
			if (cursor >= end) break;
		}
	};

	walk(root, [], 1, 0, 360);
	return segments;
}

/** Deepest ring present in a layout (0 when empty). */
export function sunburstDepth(segments: readonly SunburstSegment[]): number {
	return segments.reduce((max, segment) => Math.max(max, segment.depth), 0);
}

function polar(cx: number, cy: number, radius: number, angleDeg: number): [number, number] {
	const rad = ((angleDeg - 90) * Math.PI) / 180;
	return [cx + radius * Math.cos(rad), cy + radius * Math.sin(rad)];
}

const fmt = (value: number) => Math.round(value * 100) / 100;

/** SVG path for one annular segment (daisy's `describeArc`, angles in degrees). */
export function arcPath(
	cx: number,
	cy: number,
	innerRadius: number,
	outerRadius: number,
	startAngle: number,
	endAngle: number,
): string {
	if (endAngle - startAngle >= 359.999) {
		// SVG ignores an arc whose endpoints coincide. Use two semicircles per edge.
		const edge = (radius: number, sweep: 0 | 1) => {
			const start = polar(cx, cy, radius, startAngle).map(fmt).join(" ");
			const opposite = polar(cx, cy, radius, startAngle + 180)
				.map(fmt)
				.join(" ");
			const arc = `A ${fmt(radius)} ${fmt(radius)} 0 0 ${sweep}`;
			return `${start} ${arc} ${opposite} ${arc} ${start}`;
		};
		return `M ${edge(outerRadius, 1)} L ${edge(innerRadius, 0)} Z`;
	}
	const end = endAngle;
	const [x1, y1] = polar(cx, cy, outerRadius, startAngle);
	const [x2, y2] = polar(cx, cy, outerRadius, end);
	const [x3, y3] = polar(cx, cy, innerRadius, end);
	const [x4, y4] = polar(cx, cy, innerRadius, startAngle);
	const largeArc = end - startAngle > 180 ? 1 : 0;
	return [
		`M ${fmt(x1)} ${fmt(y1)}`,
		`A ${fmt(outerRadius)} ${fmt(outerRadius)} 0 ${largeArc} 1 ${fmt(x2)} ${fmt(y2)}`,
		`L ${fmt(x3)} ${fmt(y3)}`,
		`A ${fmt(innerRadius)} ${fmt(innerRadius)} 0 ${largeArc} 0 ${fmt(x4)} ${fmt(y4)}`,
		"Z",
	].join(" ");
}

const THEME_SEEDS = [
	"var(--semantic-color-background-fill-data-viz-100, var(--semantic-color-background-fill-primary, AccentColor))",
	"var(--semantic-color-background-fill-data-viz-200, var(--semantic-color-text-positive, AccentColor))",
	"var(--semantic-color-background-fill-data-viz-300, var(--semantic-color-text-warning, AccentColor))",
	"var(--semantic-color-background-fill-data-viz-400, var(--semantic-color-text-negative, AccentColor))",
	"var(--semantic-color-background-fill-data-viz-500, var(--semantic-color-text-code-keyword, AccentColor))",
	"var(--semantic-color-background-fill-data-viz-600, var(--semantic-color-text-code-type, AccentColor))",
] as const;

/** Stable branch slots from Elanor colour roles, shaded by absolute depth.
 * CSS resolves the active theme; the chart does not need to watch or rebuild it.
 */
export function sunburstColor(path: string, depth: number): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < path.length; i++) hash = Math.imul(hash ^ path.charCodeAt(i), 0x01000193) >>> 0;
	const seed = THEME_SEEDS[hash % THEME_SEEDS.length]!;
	const shade = 100 - Math.min(30, Math.max(0, depth - 1) * 10);
	return shade === 100
		? seed
		: `color-mix(in oklch, ${seed} ${shade}%, var(--semantic-color-background-surface, Canvas))`;
}

/** Finds the node at a name path below `root`, or `root` itself when not found. */
export function sunburstNodeAt(root: SunburstNode, path: readonly SunburstNode[]): SunburstNode {
	let node = root;
	for (const step of path) {
		const next = node.children?.find((child) => child === step || child.name === step.name);
		if (!next) return root;
		node = next;
	}
	return node;
}

/** Resolves a zoom id path against a tree; stops at the deepest match. */
export function resolveZoomPath(root: SunburstNode, ids: readonly string[]): SunburstNode[] {
	const path: SunburstNode[] = [];
	let node = root;
	for (const id of ids) {
		const next = node.children?.find((child) => child.id === id);
		if (!next) break;
		path.push(next);
		node = next;
	}
	return path;
}
