// The boards two threads draw, as the board's `draw` tool takes them: a map and a chart, wide and full of colour, so that
// their small previews tell them apart.

type Look = { readonly color?: string; readonly stroke?: string; readonly fill?: string };
type Shape = Look & { readonly kind: string; readonly [field: string]: unknown };

const W = 560;
const H = 280;

const rect = (x: number, y: number, w: number, h: number, look: Look): Shape => ({ kind: "rect", x, y, w, h, ...look });
/** An ellipse about its centre. */
const hill = (x: number, y: number, w: number, h: number, rotation: number, look: Look): Shape => ({
	kind: "ellipse",
	x: x - w / 2,
	y: y - h / 2,
	w,
	h,
	rotation,
	...look,
});

/** A closed curve through `points`, as a hand would draw it. */
function loop(points: readonly (readonly [number, number])[], look: Look): Shape {
	const at = (index: number) => points[(index + points.length) % points.length]!;
	const all: number[] = [];
	for (let index = 0; index < points.length; index++)
		for (let step = 0; step < 8; step++) {
			const t = step / 8;
			for (const axis of [0, 1] as const) {
				const [a, b, c, d] = [at(index - 1)[axis], at(index)[axis], at(index + 1)[axis], at(index + 2)[axis]];
				const value =
					0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t ** 2 + (3 * b - a - 3 * c + d) * t ** 3);
				all.push(Math.round(value * 10) / 10);
			}
		}
	return { kind: "pencil", points: [...all, ...points[0]!], ...look };
}

const TRAIL = [
	[80, 214],
	[96, 140],
	[150, 104],
	[200, 52],
	[258, 78],
	[312, 126],
	[366, 98],
	[430, 44],
	[496, 74],
	[490, 146],
	[424, 176],
	[344, 164],
	[276, 204],
	[180, 240],
] as const;

/** The ridge loop on its map: two hills, higher where they are lighter, a lake and the trail. */
export const RIDGE_LOOP: readonly Shape[] = [
	rect(0, 0, W, H, { color: "green", fill: "solid", stroke: "thin" }),
	...[1, 0.74, 0.5, 0.28].flatMap((size) => [
		hill(190, 146, 330 * size, 230 * size, -0.12, { color: "ink", fill: "tint", stroke: "medium" }),
		hill(432, 108, 220 * size, 180 * size, 0.2, { color: "ink", fill: "tint", stroke: "medium" }),
	]),
	hill(440, 246, 190, 54, 0, { color: "blue", fill: "solid", stroke: "thin" }),
	loop(TRAIL, { color: "orange", stroke: "thick" }),
	hill(80, 214, 34, 34, 0, { color: "ink", fill: "solid", stroke: "thin" }),
	hill(80, 214, 16, 16, 0, { color: "orange", fill: "solid", stroke: "thin" }),
];

const LEFT = [100, 94, 88, 81, 75, 68, 62, 55, 49];

/** The battery through an eight hour hike: the hours measured, and those to come. */
export const BATTERY: readonly Shape[] = [
	rect(0, 0, W, H, { color: "violet", fill: "solid", stroke: "thin" }),
	...LEFT.map((left, hour) =>
		rect(16 + hour * 59.5, H - 14 - left * 2.4, 48, left * 2.4, {
			color: hour > 3 ? "ink" : hour === 3 ? "yellow" : "orange",
			fill: hour > 3 ? "tint" : "solid",
			stroke: "thin",
		}),
	),
];
