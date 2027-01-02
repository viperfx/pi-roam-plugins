import { type Camera, fitted } from "../../shared/viewport/geometry.ts";
import type { MindmapDocument, MindmapLayout, MindmapLink, MindmapNode, MindmapSide } from "./yaml-codec.ts";

export interface NodeBoxSize {
	readonly width: number;
	readonly height: number;
	readonly lines: readonly string[];
}

export interface PositionedMindmapNode {
	readonly id: string;
	readonly node: MindmapNode;
	readonly parentId: string | null;
	readonly depth: number;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly lines: readonly string[];
	readonly branchSide: MindmapSide | "center";
	readonly hiddenChildCount: number;
}

export interface PositionedTreeEdge {
	readonly key: string;
	readonly fromId: string;
	readonly toId: string;
	readonly path: string;
}

export interface PositionedCrossLink {
	readonly key: string;
	readonly fromId: string;
	readonly toId: string;
	readonly label?: string | undefined;
	readonly path: string;
	readonly labelX: number;
	readonly labelY: number;
}

export interface MindmapBounds {
	readonly minX: number;
	readonly minY: number;
	readonly maxX: number;
	readonly maxY: number;
	readonly width: number;
	readonly height: number;
}

export interface MindmapLayoutResult {
	readonly layout: MindmapLayout;
	readonly nodes: readonly PositionedMindmapNode[];
	readonly nodeById: ReadonlyMap<string, PositionedMindmapNode>;
	readonly treeEdges: readonly PositionedTreeEdge[];
	readonly crossLinks: readonly PositionedCrossLink[];
	readonly bounds: MindmapBounds;
}

export interface MindmapViewportTransform {
	readonly panX: number;
	readonly panY: number;
	readonly zoom: number;
}

/** Convert the existing screen translation to one world-space top-left camera. */
export const cameraOf = ({ panX, panY, zoom }: MindmapViewportTransform): Camera => ({
	x: -panX / zoom,
	y: -panY / zoom,
	zoom,
});
export const transformOf = ({ x, y, zoom }: Camera): MindmapViewportTransform => ({
	panX: Math.round(-x * zoom * 10) / 10,
	panY: Math.round(-y * zoom * 10) / 10,
	zoom,
});

const NODE_MIN_WIDTH = 104;
const NODE_MAX_TEXT_WIDTH = 240;
const NODE_MIN_HEIGHT = 38;
const NODE_PAD_X = 20;
const NODE_PAD_Y = 10;
const LINE_HEIGHT = 20;
const HORIZONTAL_GAP = 88;
const VERTICAL_GAP = 64;
const SIBLING_GAP = 24;
const COUSIN_GAP = 36;

export const MIN_ZOOM = 0.001;
export const MAX_ZOOM = 4;

/** Strip Markdown inline formatting so width and SVG fallback text reflect visible characters. */
export function stripInlineMarkdown(raw: string): string {
	return raw
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt ? `[Image: ${alt}]` : "[Image]"))
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/_([^_]+)_/g, "$1")
		.replace(/^#{1,6}\s+/gm, "");
}

function isWideCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0x1f300 && cp <= 0x1faff)
	);
}

export function estimateTextLinePx(line: string): number {
	let width = 0;
	for (const ch of line) {
		const cp = ch.codePointAt(0) ?? 32;
		if (isWideCodePoint(cp)) width += 14;
		else if (ch === " ") width += 4.8;
		else if ("ilI1|.,:;!'`".includes(ch)) width += 5.0;
		else if ("mwMW@%".includes(ch)) width += 11.0;
		else if (ch >= "A" && ch <= "Z") width += 9.2;
		else width += 8.1;
	}
	return Math.ceil(width);
}

function wrapLineToWidth(line: string, maxPx: number): string[] {
	const trimmed = line.trimEnd();
	if (!trimmed) return [""];
	if (estimateTextLinePx(trimmed) <= maxPx) return [trimmed];

	const words = trimmed.split(/(\s+)/).filter((part) => part.length > 0);
	const wrapped: string[] = [];
	let current = "";

	for (const token of words) {
		if (!current && /^\s+$/.test(token)) continue;
		const candidate = current + token;
		if (estimateTextLinePx(candidate) <= maxPx) {
			current = candidate;
			continue;
		}
		if (current.trim()) {
			wrapped.push(current.trimEnd());
			current = "";
			if (/^\s+$/.test(token)) continue;
		}
		if (estimateTextLinePx(token) <= maxPx) {
			current = token;
		} else {
			// Hard-wrap long unbroken token
			let chunk = "";
			for (const ch of token) {
				if (estimateTextLinePx(chunk + ch) > maxPx && chunk) {
					wrapped.push(chunk);
					chunk = ch;
				} else {
					chunk += ch;
				}
			}
			current = chunk;
		}
	}
	if (current.trim() || wrapped.length === 0) {
		wrapped.push(current.trimEnd());
	}
	return wrapped;
}

export function measureNodeBox(node: MindmapNode): NodeBoxSize {
	const plain = stripInlineMarkdown(node.text || "");
	const rawLines = plain.split(/\r?\n/);
	const wrappedLines: string[] = [];
	for (const rawLine of rawLines) {
		wrappedLines.push(...wrapLineToWidth(rawLine, NODE_MAX_TEXT_WIDTH));
	}
	const nonEmptyLines = wrappedLines.length > 0 ? wrappedLines : ["Node"];
	let maxLinePx = 28;
	for (const line of nonEmptyLines) {
		maxLinePx = Math.max(maxLinePx, estimateTextLinePx(line));
	}
	const badgeExtra = node.children.length > 0 ? 30 : 0;
	const width = Math.max(NODE_MIN_WIDTH, Math.min(NODE_MAX_TEXT_WIDTH, maxLinePx) + NODE_PAD_X * 2 + badgeExtra);
	const height = Math.max(NODE_MIN_HEIGHT, nonEmptyLines.length * LINE_HEIGHT + NODE_PAD_Y * 2);
	return { width, height, lines: nonEmptyLines };
}

interface VisibleItem {
	readonly node: MindmapNode;
	readonly parentId: string | null;
	readonly depth: number;
	readonly box: NodeBoxSize;
	readonly branchSide: MindmapSide | "center";
	readonly hiddenChildCount: number;
	readonly children: VisibleItem[];
	x: number;
	y: number;
}

function countAllDescendants(node: MindmapNode): number {
	let count = 0;
	for (const child of node.children) {
		count += 1 + countAllDescendants(child);
	}
	return count;
}

function buildVisibleTree(root: MindmapNode, layout: MindmapLayout): VisibleItem {
	function build(
		node: MindmapNode,
		parentId: string | null,
		depth: number,
		inheritedSide: MindmapSide | "center",
		indexInRoot: number,
	): VisibleItem {
		const side: MindmapSide | "center" =
			depth === 0
				? "center"
				: depth === 1 && layout === "horizontal-tree"
					? (node.side ?? (indexInRoot % 2 === 0 ? "right" : "left"))
					: inheritedSide;
		const isCollapsed = Boolean(node.collapsed && depth > 0 && node.children.length > 0);
		const hiddenChildCount = isCollapsed ? countAllDescendants(node) : 0;
		const visibleChildren = isCollapsed
			? []
			: node.children.map((child, idx) => build(child, node.id, depth + 1, side, idx));
		return {
			node,
			parentId,
			depth,
			box: measureNodeBox(node),
			branchSide: side,
			hiddenChildCount,
			children: visibleChildren,
			x: 0,
			y: 0,
		};
	}
	return build(root, null, 0, "center", 0);
}

/**
 * Tidy 1D subtree span layout along secondary axis (`height` for horizontal trees, `width` for vertical trees).
 */
function layoutTidyDirection(
	items: readonly VisibleItem[],
	axis: "horizontal" | "vertical",
	sign: 1 | -1,
	startPrimary: number,
): void {
	function measureSpan(item: VisibleItem): number {
		const ownSpan = axis === "horizontal" ? item.box.height : item.box.width;
		if (item.children.length === 0) return ownSpan;
		let childrenSpan = 0;
		for (let i = 0; i < item.children.length; i += 1) {
			if (i > 0) {
				const gap =
					item.children[i - 1]!.children.length > 0 || item.children[i]!.children.length > 0
						? COUSIN_GAP
						: SIBLING_GAP;
				childrenSpan += gap;
			}
			childrenSpan += measureSpan(item.children[i]!);
		}
		return Math.max(ownSpan, childrenSpan);
	}

	const spans = new Map<VisibleItem, number>();
	function cacheSpans(item: VisibleItem): number {
		let childTotal = 0;
		for (let i = 0; i < item.children.length; i += 1) {
			if (i > 0) {
				const gap =
					item.children[i - 1]!.children.length > 0 || item.children[i]!.children.length > 0
						? COUSIN_GAP
						: SIBLING_GAP;
				childTotal += gap;
			}
			childTotal += cacheSpans(item.children[i]!);
		}
		const ownSpan = axis === "horizontal" ? item.box.height : item.box.width;
		const total = Math.max(ownSpan, childTotal);
		spans.set(item, total);
		return total;
	}

	let groupSpan = 0;
	for (let i = 0; i < items.length; i += 1) {
		if (i > 0) groupSpan += COUSIN_GAP;
		groupSpan += cacheSpans(items[i]!);
	}

	function place(item: VisibleItem, primaryCenter: number, secondaryCenter: number): void {
		if (axis === "horizontal") {
			item.x = primaryCenter;
			item.y = secondaryCenter;
		} else {
			item.x = secondaryCenter;
			item.y = primaryCenter;
		}
		if (item.children.length === 0) return;

		const ownPrimary = axis === "horizontal" ? item.box.width : item.box.height;
		const levelGap = axis === "horizontal" ? HORIZONTAL_GAP : VERTICAL_GAP;

		let childrenSpan = 0;
		for (let i = 0; i < item.children.length; i += 1) {
			if (i > 0) {
				const gap =
					item.children[i - 1]!.children.length > 0 || item.children[i]!.children.length > 0
						? COUSIN_GAP
						: SIBLING_GAP;
				childrenSpan += gap;
			}
			childrenSpan += spans.get(item.children[i]!) ?? measureSpan(item.children[i]!);
		}

		let cursor = secondaryCenter - childrenSpan / 2;
		for (let i = 0; i < item.children.length; i += 1) {
			const child = item.children[i]!;
			const childSpan = spans.get(child)!;
			const childOwnPrimary = axis === "horizontal" ? child.box.width : child.box.height;
			const childPrimary = primaryCenter + sign * (ownPrimary / 2 + levelGap + childOwnPrimary / 2);
			const childSecondary = cursor + childSpan / 2;
			place(child, childPrimary, childSecondary);
			const nextGap =
				i + 1 < item.children.length
					? item.children[i]!.children.length > 0 || item.children[i + 1]!.children.length > 0
						? COUSIN_GAP
						: SIBLING_GAP
					: 0;
			cursor += childSpan + nextGap;
		}
	}

	let topCursor = -groupSpan / 2;
	for (let i = 0; i < items.length; i += 1) {
		const item = items[i]!;
		const span = spans.get(item)!;
		const ownPrimary = axis === "horizontal" ? item.box.width : item.box.height;
		place(item, startPrimary + sign * (ownPrimary / 2), topCursor + span / 2);
		topCursor += span + COUSIN_GAP;
	}
}

function applyHorizontalLayout(root: VisibleItem): void {
	root.x = 0;
	root.y = 0;
	const rightChildren = root.children.filter((c) => c.branchSide !== "left");
	const leftChildren = root.children.filter((c) => c.branchSide === "left");
	if (rightChildren.length > 0) {
		layoutTidyDirection(rightChildren, "horizontal", 1, root.box.width / 2 + HORIZONTAL_GAP);
	}
	if (leftChildren.length > 0) {
		layoutTidyDirection(leftChildren, "horizontal", -1, -(root.box.width / 2 + HORIZONTAL_GAP));
	}
}

function applyVerticalLayout(root: VisibleItem): void {
	layoutTidyDirection([root], "vertical", 1, -root.box.height / 2);
	const dx = root.x;
	const dy = root.y;
	function recenter(item: VisibleItem): void {
		item.x -= dx;
		item.y -= dy;
		for (const child of item.children) recenter(child);
	}
	recenter(root);
}

function applyRadialLayout(root: VisibleItem): void {
	root.x = 0;
	root.y = 0;
	if (root.children.length === 0) return;

	const weights = new Map<VisibleItem, number>();
	const maxSizeByDepth = new Map<number, number>();

	function measureWeight(item: VisibleItem): number {
		const diag = Math.max(item.box.width, item.box.height);
		maxSizeByDepth.set(item.depth, Math.max(maxSizeByDepth.get(item.depth) ?? 0, diag));
		if (item.children.length === 0) {
			const w = Math.max(1, diag / 100);
			weights.set(item, w);
			return w;
		}
		let sum = 0;
		for (const child of item.children) sum += measureWeight(child);
		const w = Math.max(sum, diag / 100);
		weights.set(item, w);
		return w;
	}
	measureWeight(root);

	// Compute cumulative ring radii so nodes on each ring have generous arc clearance.
	const countByDepth = new Map<number, number>();
	function countDepths(item: VisibleItem): void {
		countByDepth.set(item.depth, (countByDepth.get(item.depth) ?? 0) + 1);
		for (const c of item.children) countDepths(c);
	}
	countDepths(root);

	const radiusByDepth = new Map<number, number>([[0, 0]]);
	const maxDepth = Math.max(...countByDepth.keys());
	let currentRadius = 0;
	for (let d = 1; d <= maxDepth; d += 1) {
		const prevSize = maxSizeByDepth.get(d - 1) ?? 120;
		const currSize = maxSizeByDepth.get(d) ?? 120;
		const countAtDepth = countByDepth.get(d) ?? 1;
		const minCircumferenceRadius = (countAtDepth * (currSize + 28)) / (2 * Math.PI);
		currentRadius = Math.max(currentRadius + (prevSize + currSize) / 2 + 64, minCircumferenceRadius);
		radiusByDepth.set(d, currentRadius);
	}

	function placeAngular(items: readonly VisibleItem[], startAngle: number, endAngle: number): void {
		let totalWeight = 0;
		for (const item of items) totalWeight += weights.get(item) ?? 1;
		let angleCursor = startAngle;
		for (const item of items) {
			const share = ((weights.get(item) ?? 1) / Math.max(0.0001, totalWeight)) * (endAngle - startAngle);
			const midAngle = angleCursor + share / 2;
			const r = radiusByDepth.get(item.depth) ?? item.depth * 170;
			item.x = r * Math.cos(midAngle - Math.PI / 2);
			item.y = r * Math.sin(midAngle - Math.PI / 2);
			if (item.children.length > 0) {
				placeAngular(item.children, angleCursor, angleCursor + share);
			}
			angleCursor += share;
		}
	}

	placeAngular(root.children, 0, Math.PI * 2);
}

function applyForceDirectedLayout(root: VisibleItem): void {
	const all: VisibleItem[] = [];
	const edges: { readonly source: number; readonly target: number }[] = [];
	const indexByItem = new Map<VisibleItem, number>();

	function collect(item: VisibleItem): void {
		const idx = all.length;
		indexByItem.set(item, idx);
		all.push(item);
		for (const child of item.children) {
			collect(child);
			edges.push({ source: idx, target: indexByItem.get(child)! });
		}
	}
	collect(root);

	if (all.length <= 1) {
		root.x = 0;
		root.y = 0;
		return;
	}

	// Deterministic golden-angle spiral seed around parent depth so identical inputs yield identical layouts.
	const goldenAngle = Math.PI * (3 - Math.sqrt(5));
	for (let i = 0; i < all.length; i += 1) {
		const item = all[i]!;
		if (i === 0) {
			item.x = 0;
			item.y = 0;
		} else {
			const radius = 120 * Math.sqrt(i) + item.depth * 55;
			const angle = i * goldenAngle;
			item.x = radius * Math.cos(angle);
			item.y = radius * Math.sin(angle);
		}
	}

	const vx = new Float64Array(all.length);
	const vy = new Float64Array(all.length);
	const radii = all.map((item) => Math.hypot(item.box.width / 2, item.box.height / 2) + 14);

	const iterations = 140;
	for (let step = 0; step < iterations; step += 1) {
		const alpha = 1 - step / iterations;
		const chargeStrength = -2200 * alpha;
		const springStrength = 0.14 * alpha;
		const centerGravity = 0.025 * alpha;

		// Repulsion + collision separation
		for (let i = 0; i < all.length; i += 1) {
			for (let j = i + 1; j < all.length; j += 1) {
				let dx = all[j]!.x - all[i]!.x;
				let dy = all[j]!.y - all[i]!.y;
				let distSq = dx * dx + dy * dy;
				if (distSq < 1) {
					dx = (j - i) * 0.5;
					dy = 0.5;
					distSq = dx * dx + dy * dy;
				}
				const dist = Math.sqrt(distSq);
				const force = chargeStrength / distSq;
				const fx = (dx / dist) * force;
				const fy = (dy / dist) * force;
				if (i > 0) {
					vx[i] -= fx;
					vy[i] -= fy;
				}
				vx[j] += fx;
				vy[j] += fy;

				const minDist = radii[i]! + radii[j]!;
				if (dist < minDist) {
					const overlap = (minDist - dist) * 0.55;
					const ox = (dx / dist) * overlap;
					const oy = (dy / dist) * overlap;
					if (i > 0) {
						all[i]!.x -= ox;
						all[i]!.y -= oy;
					}
					all[j]!.x += ox;
					all[j]!.y += oy;
				}
			}
		}

		// Tree spring attraction
		for (const edge of edges) {
			const s = all[edge.source]!;
			const t = all[edge.target]!;
			const dx = t.x - s.x;
			const dy = t.y - s.y;
			const dist = Math.max(1, Math.hypot(dx, dy));
			const ideal = (radii[edge.source]! + radii[edge.target]!) * 1.15 + 32;
			const delta = (dist - ideal) * springStrength;
			const fx = (dx / dist) * delta;
			const fy = (dy / dist) * delta;
			if (edge.source > 0) {
				vx[edge.source] += fx;
				vy[edge.source] += fy;
			}
			vx[edge.target] -= fx;
			vy[edge.target] -= fy;
		}

		// Gentle center gravity + velocity integration with damping
		for (let i = 1; i < all.length; i += 1) {
			vx[i] = (vx[i]! - all[i]!.x * centerGravity) * 0.68;
			vy[i] = (vy[i]! - all[i]!.y * centerGravity) * 0.68;
			all[i]!.x += vx[i]!;
			all[i]!.y += vy[i]!;
		}
		all[0]!.x = 0;
		all[0]!.y = 0;
	}
}

function applyManualPositions(item: VisibleItem): void {
	if (item.node.position) {
		item.x = item.node.position.x;
		item.y = item.node.position.y;
	}
	for (const child of item.children) {
		applyManualPositions(child);
	}
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

export function buildTreeEdgePath(
	layout: MindmapLayout,
	source: Pick<PositionedMindmapNode, "x" | "y" | "width" | "height">,
	target: Pick<PositionedMindmapNode, "x" | "y" | "width" | "height">,
): string {
	if (layout === "horizontal-tree") {
		const goingRight = target.x >= source.x;
		const sx = source.x + (goingRight ? source.width / 2 : -source.width / 2);
		const sy = source.y;
		const tx = target.x + (goingRight ? -target.width / 2 : target.width / 2);
		const ty = target.y;
		const mx = (sx + tx) / 2;
		return `M${round1(sx)},${round1(sy)} C${round1(mx)},${round1(sy)} ${round1(mx)},${round1(ty)} ${round1(tx)},${round1(ty)}`;
	}
	if (layout === "vertical-tree") {
		const goingDown = target.y >= source.y;
		const sx = source.x;
		const sy = source.y + (goingDown ? source.height / 2 : -source.height / 2);
		const tx = target.x;
		const ty = target.y + (goingDown ? -target.height / 2 : target.height / 2);
		const my = (sy + ty) / 2;
		return `M${round1(sx)},${round1(sy)} C${round1(sx)},${round1(my)} ${round1(tx)},${round1(my)} ${round1(tx)},${round1(ty)}`;
	}
	// Radial & force-directed: connect card border anchors along center-to-center vector with gentle curve.
	const start = rectBorderAnchor(source, target.x, target.y);
	const end = rectBorderAnchor(target, source.x, source.y);
	const mx = (start.x + end.x) / 2;
	const my = (start.y + end.y) / 2;
	return `M${round1(start.x)},${round1(start.y)} Q${round1(mx)},${round1(my)} ${round1(end.x)},${round1(end.y)}`;
}

export function rectBorderAnchor(
	rect: Pick<PositionedMindmapNode, "x" | "y" | "width" | "height">,
	towardX: number,
	towardY: number,
	margin = 0,
): { readonly x: number; readonly y: number } {
	const dx = towardX - rect.x;
	const dy = towardY - rect.y;
	if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
		return { x: rect.x, y: rect.y };
	}
	const hw = rect.width / 2 + margin;
	const hh = rect.height / 2 + margin;
	const scale = 1 / Math.max(Math.abs(dx) / hw, Math.abs(dy) / hh);
	return {
		x: rect.x + dx * scale,
		y: rect.y + dy * scale,
	};
}

export function makeEdgeKey(fromId: string, toId: string): string {
	return JSON.stringify([fromId, toId]);
}

export function buildCrossLinkGeometry(
	source: Pick<PositionedMindmapNode, "x" | "y" | "width" | "height">,
	target: Pick<PositionedMindmapNode, "x" | "y" | "width" | "height">,
	link: MindmapLink,
): PositionedCrossLink {
	const dx = target.x - source.x;
	const dy = target.y - source.y;
	const dist = Math.max(1, Math.hypot(dx, dy));
	// Normal offset so cross-reference arc bows away from direct parent-child lines,
	// with opposite right-hand normals so reciprocal `A -> B` and `B -> A` never overlap.
	const offset = Math.min(54, Math.max(26, dist * 0.18));
	const nx = -dy / dist;
	const ny = dx / dist;
	const controlX = (source.x + target.x) / 2 + nx * offset;
	const controlY = (source.y + target.y) / 2 + ny * offset;

	const start = rectBorderAnchor(source, controlX, controlY, 2);
	const end = rectBorderAnchor(target, controlX, controlY, 4);

	// Quadratic Bezier midpoint at t = 0.5: 0.25*P0 + 0.5*C + 0.25*P2
	const labelX = round1(0.25 * start.x + 0.5 * controlX + 0.25 * end.x);
	const labelY = round1(0.25 * start.y + 0.5 * controlY + 0.25 * end.y - 6);

	return {
		key: makeEdgeKey(link.from, link.to),
		fromId: link.from,
		toId: link.to,
		...(link.label ? { label: link.label } : {}),
		path: `M${round1(start.x)},${round1(start.y)} Q${round1(controlX)},${round1(controlY)} ${round1(end.x)},${round1(end.y)}`,
		labelX,
		labelY,
	};
}

export function computeMindmapLayout(doc: MindmapDocument): MindmapLayoutResult {
	const rootItem = buildVisibleTree(doc.root, doc.layout);

	switch (doc.layout) {
		case "vertical-tree":
			applyVerticalLayout(rootItem);
			break;
		case "radial":
			applyRadialLayout(rootItem);
			break;
		case "force-directed":
			applyForceDirectedLayout(rootItem);
			break;
		default:
			applyHorizontalLayout(rootItem);
			break;
	}

	applyManualPositions(rootItem);

	const nodes: PositionedMindmapNode[] = [];
	const nodeById = new Map<string, PositionedMindmapNode>();
	const treeEdgesRaw: { fromId: string; toId: string }[] = [];

	function collect(item: VisibleItem): void {
		const positioned: PositionedMindmapNode = {
			id: item.node.id,
			node: item.node,
			parentId: item.parentId,
			depth: item.depth,
			x: round1(item.x),
			y: round1(item.y),
			width: item.box.width,
			height: item.box.height,
			lines: item.box.lines,
			branchSide: item.branchSide,
			hiddenChildCount: item.hiddenChildCount,
		};
		nodes.push(positioned);
		nodeById.set(positioned.id, positioned);
		for (const child of item.children) {
			treeEdgesRaw.push({ fromId: item.node.id, toId: child.node.id });
			collect(child);
		}
	}
	collect(rootItem);

	const treeEdges: PositionedTreeEdge[] = treeEdgesRaw.map(({ fromId, toId }) => {
		const s = nodeById.get(fromId)!;
		const t = nodeById.get(toId)!;
		return {
			key: makeEdgeKey(fromId, toId),
			fromId,
			toId,
			path: buildTreeEdgePath(doc.layout, s, t),
		};
	});

	const crossLinks: PositionedCrossLink[] = [];
	for (const link of doc.links) {
		const s = nodeById.get(link.from);
		const t = nodeById.get(link.to);
		if (!s || !t) continue;
		crossLinks.push(buildCrossLinkGeometry(s, t, link));
	}

	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (const n of nodes) {
		minX = Math.min(minX, n.x - n.width / 2);
		maxX = Math.max(maxX, n.x + n.width / 2);
		minY = Math.min(minY, n.y - n.height / 2);
		maxY = Math.max(maxY, n.y + n.height / 2);
	}
	for (const cl of crossLinks) {
		const labelPad = cl.label ? Math.max(40, estimateTextLinePx(cl.label) / 2 + 12) : 16;
		minX = Math.min(minX, cl.labelX - labelPad);
		maxX = Math.max(maxX, cl.labelX + labelPad);
		minY = Math.min(minY, cl.labelY - 22);
		maxY = Math.max(maxY, cl.labelY + 22);
	}

	if (!Number.isFinite(minX)) {
		minX = -60;
		maxX = 60;
		minY = -24;
		maxY = 24;
	}

	return {
		layout: doc.layout,
		nodes,
		nodeById,
		treeEdges,
		crossLinks,
		bounds: {
			minX,
			minY,
			maxX,
			maxY,
			width: Math.max(1, maxX - minX),
			height: Math.max(1, maxY - minY),
		},
	};
}

export function computeFitTransform(
	layoutResult: MindmapLayoutResult,
	viewportWidth: number,
	viewportHeight: number,
	padding = 40,
): MindmapViewportTransform {
	const safeW = Math.max(120, viewportWidth);
	const safeH = Math.max(100, viewportHeight);
	const { bounds } = layoutResult;
	const effectivePadX = Math.min(padding, Math.floor(safeW * 0.12));
	const effectivePadY = Math.min(padding, Math.floor(safeH * 0.12));
	const availW = Math.max(48, safeW - effectivePadX * 2);
	const availH = Math.max(48, safeH - effectivePadY * 2);
	const camera = fitted(
		[{ x: bounds.minX, y: bounds.minY, w: bounds.width, h: bounds.height }],
		{ width: safeW, height: safeH },
		{ left: effectivePadX, right: effectivePadX, top: effectivePadY, bottom: effectivePadY },
		1.35,
		MIN_ZOOM,
		MAX_ZOOM,
	);
	const rawScale = camera?.zoom ?? Math.min(availW / bounds.width, availH / bounds.height, 1.35);
	const flooredScale = Math.floor(rawScale * 1_000_000) / 1_000_000;
	const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, flooredScale));
	const centerX = (bounds.minX + bounds.maxX) / 2;
	const centerY = (bounds.minY + bounds.maxY) / 2;
	return {
		panX: Math.round((safeW / 2 - centerX * zoom) * 10) / 10,
		panY: Math.round((safeH / 2 - centerY * zoom) * 10) / 10,
		zoom,
	};
}

/**
 * Shift `panX` / `panY` just enough to keep `node` visible inside `[margin, viewport - margin]`
 * when keyboard focus moves to an off-screen or clipped node (for example on a 390px narrow pane).
 */
export function ensureNodeVisibleTransform(
	current: MindmapViewportTransform,
	node: Pick<PositionedMindmapNode, "x" | "y" | "width" | "height">,
	viewportWidth: number,
	viewportHeight: number,
	margin = 20,
): MindmapViewportTransform {
	if (viewportWidth <= 0 || viewportHeight <= 0) return current;
	const padX = Math.min(margin, Math.floor(viewportWidth * 0.1));
	const padY = Math.min(margin, Math.floor(viewportHeight * 0.1));

	const nodeScreenW = node.width * current.zoom;
	const nodeScreenH = node.height * current.zoom;
	const left = current.panX + (node.x - node.width / 2) * current.zoom;
	const right = left + nodeScreenW;
	const top = current.panY + (node.y - node.height / 2) * current.zoom;
	const bottom = top + nodeScreenH;

	let nextPanX = current.panX;
	let nextPanY = current.panY;

	if (nodeScreenW >= viewportWidth - padX * 2) {
		if (left > padX || right < viewportWidth - padX) {
			nextPanX = viewportWidth / 2 - node.x * current.zoom;
		}
	} else if (left < padX) {
		nextPanX += padX - left;
	} else if (right > viewportWidth - padX) {
		nextPanX -= right - (viewportWidth - padX);
	}

	if (nodeScreenH >= viewportHeight - padY * 2) {
		if (top > padY || bottom < viewportHeight - padY) {
			nextPanY = viewportHeight / 2 - node.y * current.zoom;
		}
	} else if (top < padY) {
		nextPanY += padY - top;
	} else if (bottom > viewportHeight - padY) {
		nextPanY -= bottom - (viewportHeight - padY);
	}

	const roundedX = Math.round(nextPanX * 10) / 10;
	const roundedY = Math.round(nextPanY * 10) / 10;
	if (roundedX === current.panX && roundedY === current.panY) {
		return current;
	}
	return {
		zoom: current.zoom,
		panX: roundedX,
		panY: roundedY,
	};
}

/**
 * Keyboard arrow navigation across all four layouts, respecting left/right branches in horizontal-tree
 * and spatial proximity in radial and force-directed layouts.
 */
export function navigateMindmapNode(
	doc: MindmapDocument,
	layoutResult: MindmapLayoutResult,
	currentId: string | null,
	direction: "up" | "down" | "left" | "right",
): string {
	if (!currentId || !layoutResult.nodeById.has(currentId)) {
		return doc.root.id;
	}
	const current = layoutResult.nodeById.get(currentId)!;
	const visibleChildren = layoutResult.nodes.filter((n) => n.parentId === current.id);

	const siblingMove = (delta: -1 | 1): string | undefined => {
		if (!current.parentId) return undefined;
		const siblings = layoutResult.nodes.filter(
			(n) => n.parentId === current.parentId && n.branchSide === current.branchSide,
		);
		const idx = siblings.findIndex((s) => s.id === current.id);
		if (idx < 0) return undefined;
		return siblings[idx + delta]?.id;
	};

	if (doc.layout === "horizontal-tree") {
		if (direction === "up")
			return siblingMove(-1) ?? spatialNearest(current, layoutResult.nodes, 0, -1) ?? current.id;
		if (direction === "down")
			return siblingMove(1) ?? spatialNearest(current, layoutResult.nodes, 0, 1) ?? current.id;
		if (current.id === doc.root.id) {
			const sideWanted: MindmapSide = direction === "left" ? "left" : "right";
			const match = visibleChildren.find((c) => c.branchSide === sideWanted) ?? visibleChildren[0];
			return match?.id ?? current.id;
		}
		if (current.branchSide === "left") {
			if (direction === "left") return visibleChildren[0]?.id ?? current.id;
			if (direction === "right") return current.parentId ?? current.id;
		} else {
			if (direction === "right") return visibleChildren[0]?.id ?? current.id;
			if (direction === "left") return current.parentId ?? current.id;
		}
	}

	if (doc.layout === "vertical-tree") {
		if (direction === "up") return current.parentId ?? current.id;
		if (direction === "down") return visibleChildren[0]?.id ?? current.id;
		if (direction === "left")
			return siblingMove(-1) ?? spatialNearest(current, layoutResult.nodes, -1, 0) ?? current.id;
		if (direction === "right")
			return siblingMove(1) ?? spatialNearest(current, layoutResult.nodes, 1, 0) ?? current.id;
	}

	// Radial & force-directed: directional spatial cone search with fallback to parent/child
	const dirVec =
		direction === "left"
			? { dx: -1, dy: 0 }
			: direction === "right"
				? { dx: 1, dy: 0 }
				: direction === "up"
					? { dx: 0, dy: -1 }
					: { dx: 0, dy: 1 };
	return spatialNearest(current, layoutResult.nodes, dirVec.dx, dirVec.dy) ?? current.id;
}

function spatialNearest(
	current: PositionedMindmapNode,
	candidates: readonly PositionedMindmapNode[],
	dirX: number,
	dirY: number,
): string | undefined {
	let bestId: string | undefined;
	let bestScore = Number.POSITIVE_INFINITY;

	for (const cand of candidates) {
		if (cand.id === current.id) continue;
		const vx = cand.x - current.x;
		const vy = cand.y - current.y;
		const proj = vx * dirX + vy * dirY;
		if (proj <= 4) continue;
		const perp = Math.abs(vx * dirY - vy * dirX);
		const score = proj + perp * 1.8;
		if (score < bestScore) {
			bestScore = score;
			bestId = cand.id;
		}
	}
	return bestId;
}
