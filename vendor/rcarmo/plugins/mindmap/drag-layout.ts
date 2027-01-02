// Card alignment follows Kurowire 0.17.1 geometry.ts and grid/gestures.ts (shared/kurowire-MIT.txt).
import { type Box, boundsOf, overlapping, type Point } from "../../shared/viewport/geometry.ts";
import {
	buildCrossLinkGeometry,
	buildTreeEdgePath,
	type MindmapLayoutResult,
	type PositionedMindmapNode,
} from "./layout.ts";

export interface Guide {
	axis: "x" | "y";
	at: number;
	from: number;
	to: number;
}
export interface Translation {
	ids: ReadonlySet<string>;
	dx: number;
	dy: number;
	guides: readonly Guide[];
}
export const GRID_UNIT = 20;
const box = (n: PositionedMindmapNode) => ({ x: n.x - n.width / 2, y: n.y - n.height / 2, w: n.width, h: n.height });
// Snap the entire selection, not each member. Only visible stationary cards supply guides.
export function dragTranslation(
	nodes: readonly PositionedMindmapNode[],
	ids: ReadonlySet<string>,
	delta: Point,
	view: Box,
	zoom: number,
	free: boolean,
): Translation {
	const guides: Guide[] = [];
	const result = { ids, dx: delta.x, dy: delta.y, guides };
	if (free) return result;
	const bounds = boundsOf(nodes.filter((n) => ids.has(n.id)).map(box));
	if (!bounds) return result;
	const moving = { ...bounds, x: bounds.x + delta.x, y: bounds.y + delta.y };
	const others = nodes
		.filter((n) => !ids.has(n.id))
		.map(box)
		.filter((b) => overlapping(b, view));
	for (const axis of ["x", "y"] as const) {
		const length = axis === "x" ? "w" : "h",
			cross = axis === "x" ? "y" : "x",
			span = axis === "x" ? "h" : "w";
		const lines = (b: Box) => [b[axis], b[axis] + b[length] / 2, b[axis] + b[length]];
		const mine = lines(moving);
		let shift = Infinity,
			guide: Guide | undefined;
		for (const other of others)
			for (const at of lines(other))
				for (const line of mine) {
					const gap = at - line;
					if (Math.abs(gap) > 7 / zoom || Math.abs(gap) >= Math.abs(shift)) continue;
					shift = gap;
					guide = {
						axis,
						at,
						from: Math.min(moving[cross], other[cross]),
						to: Math.max(moving[cross] + moving[span], other[cross] + other[span]),
					};
				}
		if (guide) guides.push(guide);
		else shift = Math.round(moving[axis] / GRID_UNIT) * GRID_UNIT - moving[axis];
		if (axis === "x") result.dx += shift;
		else result.dy += shift;
	}
	return result;
}

/** A paint-only projection. Fit, hit tests, presence, exports and the saved document keep the real layout. */
export function previewDrag(layout: MindmapLayoutResult, move: Translation | undefined) {
	if (!move) return layout;
	const { ids, dx, dy } = move;
	const nodes = layout.nodes.map((node) => (ids.has(node.id) ? { ...node, x: node.x + dx, y: node.y + dy } : node));
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const treeEdges = layout.treeEdges.map((edge) =>
		ids.has(edge.fromId) || ids.has(edge.toId)
			? { ...edge, path: buildTreeEdgePath(layout.layout, byId.get(edge.fromId)!, byId.get(edge.toId)!) }
			: edge,
	);
	const crossLinks = layout.crossLinks.map((link) =>
		ids.has(link.fromId) || ids.has(link.toId)
			? buildCrossLinkGeometry(byId.get(link.fromId)!, byId.get(link.toId)!, {
					from: link.fromId,
					to: link.toId,
					...(link.label ? { label: link.label } : {}),
				})
			: link,
	);
	return { nodes, treeEdges, crossLinks };
}
