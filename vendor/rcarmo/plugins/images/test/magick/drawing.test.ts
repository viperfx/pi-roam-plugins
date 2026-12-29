import assert from "node:assert/strict";
import { before, it } from "node:test";
import { type IMagickImage, ImageMagick } from "@imagemagick/magick-wasm";
import { PNG } from "pngjs";
import { bundledMagickFont, initialiseMagick } from "../../codec/magick-runtime.ts";
import { drawingHandlers } from "../../codec/primitive-drawing.ts";
import type { PrimitiveContext } from "../../codec/primitives-api.ts";
import { drawingAdapters, drawingPending, drawingSpecs } from "../../magick/drawing.ts";
import { type Args, type PrimitiveId, validate } from "../../magick/spec.ts";

const width = 196;
const height = 88;

before(() => initialiseMagick());

const white = [255, 255, 255, 255];
const red = [255, 0, 0, 255];
const blue = [0, 0, 255, 255];
const raster = new PNG({ width, height });
raster.data.fill(255);
const fixture = PNG.sync.write(raster);
const colorFixture = new PNG({ width: 112, height: 56 });
for (let i = 0; i < colorFixture.data.length; i += 4) colorFixture.data.set(red, i);
const photo = PNG.sync.write(colorFixture);

type Pixels = { width: number; height: number; data: Uint8Array };
const sample = (image: Pixels, x: number, y: number) => {
	const start = (y * image.width + x) * 4;
	return Array.from(image.data.slice(start, start + 4));
};
function inspect(image: IMagickImage): Pixels {
	const { width, height } = image;
	return { width, height, data: image.getPixels((p) => p.toByteArray(0, 0, width, height, "RGBA"))! };
}
function notUsed(): never {
	throw Error("Unexpected context call in drawing fixture");
}
function context(image: IMagickImage): PrimitiveContext {
	return {
		image: () => image,
		collection: notUsed,
		source: notUsed,
		font: bundledMagickFont,
		replaceImage: notUsed,
		replaceCollection: notUsed,
		checkExtent: (w, h) => assert.ok(w > 0 && h > 0 && w * h <= 16_000_000),
	};
}
function invoke(ctx: PrimitiveContext, id: PrimitiveId, args: Args) {
	const spec = drawingSpecs.find((entry) => entry.id === id)!;
	validate(spec.args, args);
	const result = drawingHandlers[id]!(ctx, args);
	validate(spec.result, result);
	return result;
}
function run(id: PrimitiveId, args: Args, input = fixture): Pixels {
	return ImageMagick.read(input, (image) => {
		invoke(context(image), id, args);
		return inspect(image);
	});
}
const draw = (...commands: Args[]) => run("image.draw", { commands });
const fill = (color: string): Args => ({ op: "fillColor", color });
const stroke = (color: string): Args => ({ op: "strokeColor", color });
const shape = (x: number, y: number, right: number, bottom: number): Args => ({ op: "rectangle", x, y, right, bottom });
const label = (text: string, x = 8, y = 22): Args => ({ op: "text", x, y, text });
const size = (size: number): Args => ({ op: "fontPointSize", size });
const path = (op: "path" | "paths", steps: Args[]): Args => ({ op, steps });
const at = (op: string, x: number, y: number): Args => ({ op, x, y });

function ink(picture: Pixels) {
	let left = picture.width;
	let top = picture.height;
	let right = -1;
	let bottom = -1;
	let count = 0;
	let soft = 0;
	for (let y = 0; y < picture.height; y++) {
		for (let x = 0; x < picture.width; x++) {
			const r = picture.data[(y * picture.width + x) * 4]!;
			if (r >= 245) continue;
			left = Math.min(left, x);
			top = Math.min(top, y);
			right = Math.max(right, x);
			bottom = Math.max(bottom, y);
			count++;
			if (r > 0) soft++;
		}
	}
	return { left, top, right, bottom, count, soft };
}

it("covers the pinned wand, builder and path inventories with callable bounded examples", () => {
	const checked = [
		...Object.keys(drawingAdapters),
		...Object.keys(drawingPending),
		...drawingSpecs.map(({ id }) => id),
	];
	for (const [prefix, count] of [
		["drawing.", 32],
		["drawables.", 30],
		["paths.", 5],
	] as const) {
		assert.equal(checked.filter((id) => id.startsWith(prefix)).length, count);
	}
	assert.equal(new Set(checked).size, checked.length);
	for (const [member, entry] of Object.entries(drawingAdapters)) {
		assert.ok(entry);
		const spec = drawingSpecs.find(({ id }) => id === entry.id)!;
		validate(spec.args, entry.example, member);
	}
	for (const spec of drawingSpecs) validate(spec.args, spec.example, spec.id);
});

it("draws filled points and shapes, including alpha, rounded corners and strokes", () => {
	const painted = draw(fill("#FF0000"), at("point", 2, 2), { op: "fillOpacity", percent: 50 }, shape(4, 4, 12, 12));
	assert.deepEqual(sample(painted, 2, 2), red);
	assert.deepEqual(sample(painted, 3, 3), white);
	const mixed = sample(painted, 8, 8);
	assert.equal(mixed[0], 255);
	assert.ok(mixed[1]! >= 126 && mixed[1]! <= 129);
	assert.equal(mixed[1], mixed[2]);
	const rounded = draw(
		fill("#FF0000"),
		stroke("#0000FF"),
		{ op: "strokeWidth", width: 3 },
		{ ...shape(5, 5, 25, 25), op: "roundRectangle", radiusX: 6, radiusY: 6 },
	);
	assert.deepEqual(sample(rounded, 4, 4), white);
	assert.deepEqual(sample(rounded, 5, 5), white);
	assert.deepEqual(sample(rounded, 14, 5), blue);
	assert.deepEqual(sample(rounded, 15, 15), red);
	assert.deepEqual(sample(rounded, 14, 4), blue);
});

it("changes the stroke phase with the offset and leaves actual dash gaps", () => {
	const line: Args = { op: "line", x: 8, y: 12, toX: 70, toY: 12 };
	const dashes = [
		fill("#00000000"),
		stroke("#0000FF"),
		{ op: "strokeWidth", width: 2 },
		{ op: "strokeDashArray", dash: [5, 5] },
	];
	const first = draw(...dashes, line);
	const shifted = draw(...dashes, { op: "strokeDashOffset", offset: 4 }, line);
	assert.deepEqual(sample(first, 9, 12), blue);
	assert.deepEqual(sample(first, 16, 12), white);
	assert.deepEqual(sample(shifted, 16, 12), blue);
	assert.deepEqual(sample(shifted, 12, 12), white);
});

it("uses explicit and fluent paths identically, honoring relative subpaths and fill rules", () => {
	const steps = [at("moveToAbs", 8, 8), at("lineToAbs", 24, 8), at("moveToRel", 0, 12), at("lineToRel", 16, 0)];
	const styles = [fill("#00000000"), stroke("#0000FF")];
	const explicit = draw(...styles, path("path", steps));
	const fluent = draw(...styles, path("paths", steps));
	assert.deepEqual(fluent.data, explicit.data);
	assert.deepEqual(sample(fluent, 16, 8), blue);
	assert.deepEqual(sample(fluent, 31, 20), blue);
	assert.deepEqual(sample(fluent, 24, 14), white);
	const square = (a: number, b: number) => [
		at("moveToAbs", a, a),
		at("lineToAbs", b, a),
		at("lineToAbs", b, b),
		at("lineToAbs", a, b),
		at("lineToAbs", a, a),
	];
	const nested = path("path", [...square(6, 32), ...square(12, 26)]);
	const hole = draw(fill("#FF0000"), { op: "fillRule", rule: "evenOdd" }, nested);
	const solid = draw(fill("#FF0000"), { op: "fillRule", rule: "nonZero" }, nested);
	assert.deepEqual(sample(hole, 8, 8), red);
	assert.deepEqual(sample(hole, 16, 16), white);
	assert.deepEqual(sample(solid, 16, 16), red);
});

it("paints a point, resets a canvas, replaces matching colors and respects flood boundaries", () => {
	const paint = (method: string): Args => ({ ...at("color", 16, 16), method });
	const point = draw(fill("#FF0000"), paint("point"));
	assert.deepEqual(sample(point, 16, 16), red);
	assert.deepEqual(sample(point, 16, 17), white);
	const reset = draw(fill("#FF0000"), paint("reset"));
	assert.deepEqual(sample(reset, 0, 0), red);
	assert.deepEqual(sample(reset, width - 1, height - 1), red);
	const ring = [
		fill("#FFFFFF"),
		stroke("#0000FF"),
		{ op: "strokeWidth", width: 4 },
		shape(6, 6, 25, 25),
		fill("#FF0000"),
	];
	const replaced = draw(...ring, paint("replace"));
	assert.deepEqual(sample(replaced, 16, 16), red);
	assert.deepEqual(sample(replaced, 0, 0), red);
	assert.deepEqual(sample(replaced, 6, 16), blue);
	for (const method of ["floodfill", "fillToBorder"]) {
		const inside = draw(...ring, { op: "borderColor", color: "#0000FF" }, paint(method));
		assert.deepEqual(sample(inside, 16, 16), red, method);
		assert.deepEqual(sample(inside, 6, 16), blue, method);
		assert.deepEqual(sample(inside, 0, 0), white, method);
	}
});

it("draws and annotates the same literal bundled Inter glyphs, including quotes and accents", () => {
	const text = `Café O'Neil & "Pi"`;
	const plain = draw(size(16), label(text));
	const annotated = run("image.annotate", { x: 8, y: 22, text });
	assert.deepEqual(annotated.data, plain.data);
	const extent = ink(plain);
	assert.ok(extent.count > 240);
	assert.ok(extent.right > 112, "glyphs after the apostrophe must not disappear");
	const heavy = draw({ op: "font", weight: "bold" }, size(16), label(text));
	assert.ok(ink(heavy).count > extent.count);
	assert.deepEqual(run("image.annotate", { x: 8, y: 22, text, weight: "bold" }).data, heavy.data);
	const rotated = run("image.annotate", { x: 8, y: 28, text, angle: 12 });
	assert.ok(ink(rotated).bottom > extent.bottom);
	const larger = draw(size(24), label("Aa"));
	assert.ok(ink(larger).top < ink(draw(size(16), label("Aa"))).top);
});

it("qualifies gravity, alignment, antialias, decoration, spacing and text under-color on pixels", () => {
	const normal = ink(draw(size(18), label("A B", 60)));
	const aligned = ink(draw(size(18), { op: "textAlignment", alignment: "right" }, label("A B", 60)));
	assert.ok(aligned.right < normal.right - 20);
	const gravity = ink(draw(size(18), { op: "gravity", gravity: "southeast" }, label("A B")));
	assert.ok(gravity.left > width / 2 && gravity.top > height / 2);
	const anti = (enabled: boolean) => ink(draw(size(18), { op: "textAntialias", enabled }, label("A B")));
	assert.equal(anti(false).soft, 0);
	assert.ok(anti(true).soft > 10);
	const decorated = ink(draw(size(18), { op: "textDecoration", decoration: "underline" }, label("A B", 60)));
	assert.ok(decorated.bottom > normal.bottom);
	const fitted = draw(size(18), { op: "textUnderColor", color: "#FF0000" }, label("A B"));
	assert.ok(
		Array.from({ length: width * height }, (_, i) => i * 4).some(
			(i) => fitted.data[i] === 255 && fitted.data[i + 1] === 0,
		),
	);
	const long = (op: string) => ink(draw(size(18), { op, spacing: 10 }, label("A B", 60)));
	assert.ok(long("textInterwordSpacing").right > normal.right + 4);
	assert.ok(long("textKerning").right > normal.right + 4);
	const paragraph = label("A\nB");
	const spaced = ink(draw(size(18), { op: "textInterlineSpacing", spacing: 10 }, paragraph));
	assert.ok(spaced.bottom > ink(draw(size(18), paragraph)).bottom + 4);
});

it("measures bundled Inter glyph bounds without changing the source", () => {
	ImageMagick.read(fixture, (image) => {
		const ctx = context(image);
		const measure = (text: string, size: number) =>
			invoke(ctx, "drawables.fontTypeMetrics", { text, size, weight: "bold" }) as Record<string, number>;
		const narrow = measure("II", 16);
		const wide = measure("WW", 16);
		const large = measure("WW", 32);
		assert.ok(wide.ascent! > 0 && wide.descent! < 0 && wide.underlineThickness! > 0);
		assert.ok(wide.textWidth! > narrow.textWidth! * 2);
		assert.ok(large.textHeight! > wide.textHeight! * 1.8);
		assert.ok(large.textWidth! > wide.textWidth! * 1.8);
		assert.ok(inspect(image).data.every((value) => value === 255));
	});
});

it("makes a bordered Polaroid, including visible caption glyphs and tilt", () => {
	const first = run("image.polaroid", { caption: "Café", angle: 5 }, photo);
	const second = run("image.polaroid", { caption: "WAVE", angle: 5 }, photo);
	const straight = run("image.polaroid", { caption: "Café" }, photo);
	assert.ok(first.width > 112 && first.height > 56);
	assert.notDeepEqual([first.width, first.height], [straight.width, straight.height]);
	assert.deepEqual([first.width, first.height], [second.width, second.height]);
	assert.equal(sample(first, 0, 0)[3], 0);
	assert.deepEqual(sample(first, Math.round(first.width / 2), Math.round(first.height / 3)), red);
	let captionPixels = 0;
	let whitePixels = 0;
	for (let y = Math.floor(first.height * 0.6); y < first.height; y++) {
		for (let x = 0; x < first.width; x++) {
			const a = sample(first, x, y);
			const b = sample(second, x, y);
			if (a.every((channel, i) => channel === white[i])) whitePixels++;
			if (a[0]! < 96 && a[0] === a[1] && a[1] === a[2] && a[3] === 255 && b.every((channel) => channel >= 245))
				captionPixels++;
		}
	}
	assert.ok(whitePixels > 200 && captionPixels > 20, `white ${whitePixels}, caption ${captionPixels}`);
});

it("refuses unknown fields, interpolation, invalid paths and oversized allocations before drawing", () => {
	const annotation = drawingSpecs.find(({ id }) => id === "image.annotate")!;
	for (const text of ["100%", "name@example", "one\\two", "one\0two", "", " \n  ", "1\n2\n3\n4\n5"]) {
		assert.throws(() => validate(annotation.args, { x: 8, y: 22, text }));
	}
	assert.throws(() => validate(annotation.args, { x: 8, y: 22, text: "Hi", font: "Other" }));
	assert.throws(() => draw({ op: "font", weight: "regular", file: "Inter-Regular.ttf" }, label("Hi")));
	assert.throws(() => draw({ op: "line", x: Infinity, y: 6, toX: 0, toY: 8 }));
	assert.throws(() => draw(fill("#00AA00\n"), shape(4, 4, 8, 8)));
	assert.throws(() => draw(fill("#FF0000")), /needs a shape/);
	assert.throws(
		() => draw(path("path", [at("lineToAbs", 6, 6), at("lineToRel", 8, 8)])),
		/start with an absolute move/,
	);
	assert.throws(() => draw(path("paths", [at("moveToAbs", 4000, 6), at("lineToRel", 100, 8)])), /coordinate budget/);
	assert.throws(() => draw({ ...shape(4, 4, 10, 10), op: "roundRectangle", radiusX: 4, radiusY: 2 }), /corner radii/);
	ImageMagick.read(photo, (image) => {
		const ctx = {
			...context(image),
			font: notUsed,
			checkExtent: () => {
				throw Error("fixture extent refused");
			},
		};
		const jobs: [PrimitiveId, Args][] = [
			["image.polaroid", { caption: "Café" }],
			["image.annotate", { x: 8, y: 22, text: "Hi" }],
			["image.draw", { commands: [label("Hi")] }],
		];
		for (const [id, args] of jobs) {
			assert.throws(() => invoke(ctx, id, args), /fixture extent refused/);
		}
		const wide = { width: 1000, height: 1000 } as IMagickImage;
		assert.throws(
			() =>
				invoke(context(wide), "image.draw", {
					commands: Array.from({ length: 32 }, () => ({ op: "color", x: 5, y: 5, method: "reset" })),
				}),
			/work budget/,
		);
		assert.deepEqual([image.width, image.height], [112, 56]);
		assert.deepEqual(sample(inspect(image), 0, 0), red);
	});
});

it("authenticates typed drawing and Bold Inter measurements in the isolated codec process", async () => {
	const { magickRunner } = await import("../../run-codec.ts");
	const { fileURLToPath } = await import("node:url");
	const run = magickRunner(fileURLToPath(new URL("../../", import.meta.url)));
	const state = {
		action: "magick" as const,
		inputs: [],
		sources: [],
		canvas: { width: 100, height: 42, color: "#ffffff" },
	};
	const args = { text: "Inter Café", weight: "bold", size: 16 };
	const result = await run(
		{
			...state,
			format: "png",
			steps: [
				{
					op: "image.draw",
					args: {
						commands: [
							{ op: "font", weight: "bold" },
							{ op: "fontPointSize", size: 16 },
							{ op: "fillColor", color: "#222244" },
							{ op: "text", text: "Inter Café", x: 4, y: 25 },
						],
					},
				},
				{ op: "drawables.fontTypeMetrics", args },
			],
		},
		[],
		undefined,
	);
	assert.equal(result.frames, 1);
	assert.equal(result.measurements?.[0]?.step, 2);
	const metrics = result.measurements?.[0]?.value as { textWidth: number };
	assert.ok(metrics.textWidth > 35);
	assert.ok(PNG.sync.read(Buffer.from(result.bytes!)).data.some((v) => v < 70));
});
