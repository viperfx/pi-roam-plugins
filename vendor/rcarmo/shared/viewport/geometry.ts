// Adapted from Kurowire v0.16.1 geometry.ts; see ../kurowire-MIT.txt.
export interface Point {
	readonly x: number;
	readonly y: number;
}
export type Box = Point & { readonly w: number; readonly h: number };
export type Placed = Box & { readonly id: string };
/** What shows: the grid point at the view's top left, and the zoom. */
export type Camera = Point & { readonly zoom: number };

// Finite practical bounds keep divisions, fits and interpolations away from overflow.
export const MAX_COORD = 1e15;
export const MAX_VIEW = 1e7;
export const MIN_SCALE = 1e-9;
export const MAX_SCALE = 1e9;
export const validPoint = ({ x, y }: Point) =>
	Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= MAX_COORD && Math.abs(y) <= MAX_COORD;
export const validSize = ({ width, height }: ViewSize) =>
	Number.isFinite(width) &&
	Number.isFinite(height) &&
	width >= 0 &&
	height >= 0 &&
	width <= MAX_VIEW &&
	height <= MAX_VIEW;
export const validLimits = (min: number, max: number) =>
	Number.isFinite(min) && Number.isFinite(max) && min >= MIN_SCALE && max <= MAX_SCALE && min <= max;
export const validCamera = (camera: Camera) =>
	validPoint(camera) && Number.isFinite(camera.zoom) && camera.zoom >= MIN_SCALE && camera.zoom <= MAX_SCALE;

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 2;

export const toGrid = (camera: Camera, at: Point): Point => ({
	x: camera.x + at.x / camera.zoom,
	y: camera.y + at.y / camera.zoom,
});

/** Convert a world point to stage-relative CSS pixels. */
export const toScreen = (camera: Camera, at: Point): Point => ({
	x: (at.x - camera.x) * camera.zoom,
	y: (at.y - camera.y) * camera.zoom,
});

export const clampZoom = (zoom: number, min = ZOOM_MIN, max = ZOOM_MAX) => Math.min(max, Math.max(min, zoom));

/** `camera` at `zoom`, the grid point under `at` staying there. */
export function zoomedTo(camera: Camera, zoom: number, at: Point, min = ZOOM_MIN, max = ZOOM_MAX): Camera {
	const next = clampZoom(zoom, min, max);
	const under = toGrid(camera, at);
	return { x: under.x - at.x / next, y: under.y - at.y / next, zoom: next };
}

export function boundsOf(boxes: readonly Box[]): Box | undefined {
	if (boxes.length === 0) {
		return undefined;
	}
	const x = Math.min(...boxes.map((box) => box.x));
	const y = Math.min(...boxes.map((box) => box.y));
	return {
		x,
		y,
		w: Math.max(...boxes.map((box) => box.x + box.w)) - x,
		h: Math.max(...boxes.map((box) => box.y + box.h)) - y,
	};
}

/** What the grid's own controls cover at each edge of the view, in screen pixels: a fit keeps clear of them. */
export interface Insets {
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
	readonly left: number;
}

/** How large the view is, in screen pixels. */
export interface ViewSize {
	readonly width: number;
	readonly height: number;
}

/** What a view of `size` shows of the grid; `insets`: less what they cover. */
export const viewOf = ({ x, y, zoom }: Camera, { width, height }: ViewSize, insets?: Insets): Box => {
	const { top, right, bottom, left } = insets ?? { top: 0, right: 0, bottom: 0, left: 0 };
	return {
		x: x + left / zoom,
		y: y + top / zoom,
		w: Math.max(0, width - left - right) / zoom,
		h: Math.max(0, height - top - bottom) / zoom,
	};
};

export const shiftedBy = ({ x, y, zoom }: Camera, dx: number, dy: number): Camera => ({ x: x + dx, y: y + dy, zoom });

/** The camera showing `boxes` in a view of `size`, never closer than `closest`. */
export function fitted(
	boxes: readonly Box[],
	{ width, height }: ViewSize,
	insets: Insets,
	closest = 1,
	min = ZOOM_MIN,
	max = ZOOM_MAX,
): Camera | undefined {
	if (
		!validSize({ width, height }) ||
		!validLimits(min, max) ||
		!Number.isFinite(closest) ||
		closest <= 0 ||
		![insets.top, insets.right, insets.bottom, insets.left].every(
			(n) => Number.isFinite(n) && n >= 0 && n <= MAX_VIEW,
		) ||
		boxes.some(
			(box) =>
				!validPoint(box) ||
				!Number.isFinite(box.w) ||
				!Number.isFinite(box.h) ||
				box.w < 0 ||
				box.h < 0 ||
				box.w > MAX_COORD ||
				box.h > MAX_COORD ||
				!validPoint({ x: box.x + box.w, y: box.y + box.h }),
		)
	)
		return undefined;
	const bounds = boundsOf(boxes);
	const [w, h] = [width - insets.left - insets.right, height - insets.top - insets.bottom];
	if (bounds === undefined || w <= 0 || h <= 0) {
		return undefined;
	}
	const zoom = clampZoom(Math.min(closest, w / bounds.w, h / bounds.h), min, max);
	const camera = {
		x: bounds.x + bounds.w / 2 - (insets.left + w / 2) / zoom,
		y: bounds.y + bounds.h / 2 - (insets.top + h / 2) / zoom,
		zoom,
	};
	return validCamera(camera) ? camera : undefined;
}

export const overlapping = (a: Box, b: Box) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/** How much of `a` lies over `b`. */
export const overlap = (a: Box, b: Box) =>
	Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
	Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** How much of a card has to be seen, or how much of the view it has to fill, to be what one looks at. */
const HALF = 0.5;
export const isLookedAt = (box: Box, view: Box): boolean =>
	overlap(box, view) >= HALF * Math.min(box.w * box.h, view.w * view.h);

/** Whether all of `box` is within `view`. */
export const isWithin = (box: Box, view: Box) =>
	box.x >= view.x && box.y >= view.y && box.x + box.w <= view.x + view.w && box.y + box.h <= view.y + view.h;

export const inside = (box: Box, at: Point) =>
	at.x >= box.x && at.x <= box.x + box.w && at.y >= box.y && at.y <= box.y + box.h;

/** How far a view moves, in the grid's own units, to have all of `box` clear of its edges; its start where it is larger. */
export function toShow(box: Box, view: Box, zoom: number, insets: Insets): Point {
	return {
		x: toClear(box.x, box.w, [view.x + insets.left / zoom, view.x + view.w - insets.right / zoom]),
		y: toClear(box.y, box.h, [view.y + insets.top / zoom, view.y + view.h - insets.bottom / zoom]),
	};
}

/** How far a view moves to have what begins at `from` and is `long` between its edges `low` and `high`. */
function toClear(from: number, long: number, [low, high]: readonly [low: number, high: number]): number {
	if (from + long > high) {
		return Math.min(from + long - high, from - low);
	}
	return from < low ? from - low : 0;
}

export const centreOf = (box: Box): Point => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });

/** The box between two corners, whichever way they were dragged. */
export const between = (a: Point, b: Point): Box => ({
	x: Math.min(a.x, b.x),
	y: Math.min(a.y, b.y),
	w: Math.abs(a.x - b.x),
	h: Math.abs(a.y - b.y),
});
