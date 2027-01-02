// Adapted from Kurowire v0.16.1 stores/framing.ts; see ../kurowire-MIT.txt.
import {
	type Box,
	boundsOf,
	type Camera,
	centreOf,
	fitted,
	type Insets,
	isLookedAt,
	isWithin,
	type Placed,
	shiftedBy,
	toShow,
	type ViewSize,
	viewOf,
} from "./geometry.ts";
export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
export interface FitOptions {
	insets: Insets;
	min: number;
	max: number;
	closest: number;
}
export function framed(boxes: readonly Box[], size: ViewSize, options: FitOptions): Camera | undefined {
	return fitted(boxes, size, options.insets, options.closest, options.min, options.max);
}
export function reveal(camera: Camera, box: Box, size: ViewSize, insets: Insets = NO_INSETS): Camera | undefined {
	if (size.width <= insets.left + insets.right || size.height <= insets.top + insets.bottom) return undefined;
	const delta = toShow(box, viewOf(camera, size), camera.zoom, insets);
	return shiftedBy(camera, delta.x, delta.y);
}
export interface Left extends Camera, ViewSize {
	readonly fit?: true;
	readonly all?: Box;
	readonly seen?: readonly Placed[];
}
export function leftAt(camera: Camera, size: ViewSize, boxes: readonly Placed[], options: FitOptions): Left {
	const fit = framed(boxes, size, options),
		left = { ...camera, ...size },
		view = viewOf(camera, size, options.insets);
	if (
		fit &&
		Math.hypot(camera.x - fit.x, camera.y - fit.y) * camera.zoom < 1 &&
		Math.abs(camera.zoom / fit.zoom - 1) < 0.001
	)
		return { ...left, fit: true };
	if (camera.zoom <= options.closest && boxes.length > 0 && boxes.every((box) => isWithin(box, view)))
		return { ...left, all: boundsOf(boxes) };
	const middle = centreOf(view),
		away = (b: Box) => {
			const p = centreOf(b);
			return Math.hypot(p.x - middle.x, p.y - middle.y);
		};
	return {
		...left,
		seen: boxes
			.filter((box) => isLookedAt(box, view))
			.slice()
			.sort((a, b) => away(a) - away(b)),
	};
}
export function foundAgain(
	left: Left,
	size: ViewSize,
	boxes: readonly Placed[],
	options: FitOptions,
): Camera | undefined {
	if (left.fit || size.width <= 0 || size.height <= 0) return undefined;
	const here = shiftedBy(left, (left.width - size.width) / 2 / left.zoom, (left.height - size.height) / 2 / left.zoom);
	if (left.all) {
		const now = boundsOf(boxes);
		if (!now) return undefined;
		const next = reveal(here, now, size, options.insets);
		return next && boxes.every((box) => isWithin(box, viewOf(next, size, options.insets))) ? next : undefined;
	}
	const seen = left.seen ?? [],
		view = viewOf(here, size, options.insets);
	const isSeen = (old: Placed) => boxes.some((box) => box.id === old.id && isLookedAt(box, view));
	const main = seen[0];
	if (main && (isSeen(main) || seen.filter(isSeen).length > seen.length / 2)) return here;
	const current = boxes.find((box) => box.id === main?.id);
	if (!main || !current) return undefined;
	const along = shiftedBy(here, current.x - main.x, current.y - main.y);
	return isLookedAt(current, viewOf(along, size, options.insets)) ? along : undefined;
}
