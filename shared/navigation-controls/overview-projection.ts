// Adapted from Kurowire v0.16.1 controls/minimap.tsx. See ../kurowire-MIT.txt.
import { type Box, boundsOf, type Point, type ViewSize } from "../viewport/geometry.ts";

export const OVERVIEW_SIZE = { width: 188, height: 116 } as const;

export interface OverviewProjection {
	readonly project: (box: Box) => Box;
	readonly worldAt: (point: Point) => Point;
}

/** Include our own visible world so that the overview can always bring us home. Peers do not affect its scale. */
export function projectOverview(
	boxes: readonly Box[],
	visible: Box,
	size: ViewSize = OVERVIEW_SIZE,
): OverviewProjection | undefined {
	if (![size.width, size.height].every((n) => Number.isFinite(n) && n > 0) || !validBox(visible)) return;
	const bounds = boundsOf([...boxes.filter(validBox), visible]);
	if (!bounds) return;
	const scale = Math.min(size.width / bounds.w, size.height / bounds.h);
	if (!(scale > 0) || !Number.isFinite(scale)) return;
	const left = (size.width - bounds.w * scale) / 2;
	const top = (size.height - bounds.h * scale) / 2;
	return {
		project: (box) => ({
			x: left + (box.x - bounds.x) * scale,
			y: top + (box.y - bounds.y) * scale,
			w: box.w * scale,
			h: box.h * scale,
		}),
		worldAt: (point) => ({ x: (point.x - left) / scale + bounds.x, y: (point.y - top) / scale + bounds.y }),
	};
}

export function validBox(box: Box): boolean {
	return [box.x, box.y, box.w, box.h, box.x + box.w, box.y + box.h].every(Number.isFinite) && box.w > 0 && box.h > 0;
}
