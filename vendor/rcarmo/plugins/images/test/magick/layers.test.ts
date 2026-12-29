import assert from "node:assert/strict";
import { before, it } from "node:test";
import {
	type IMagickImage,
	MagickFormat,
	MagickGeometry,
	MagickImage,
	MagickImageCollection,
	MagickReadSettings,
} from "@imagemagick/magick-wasm";
import { PNG } from "pngjs";
import { initialiseMagick } from "../../codec/magick-runtime.ts";
import { layerHandlers } from "../../codec/primitive-layers.ts";
import type { PrimitiveContext } from "../../codec/primitives-api.ts";
import { layerArtifact, layerSpecs } from "../../magick/layers.ts";
import { type Args, type PrimitiveId, validate } from "../../magick/spec.ts";

before(() => initialiseMagick());

type RGB = [number, number, number];
type RGBA = [number, number, number, number];
const black: RGB = [0, 0, 0],
	white: RGB = [255, 255, 255],
	red: RGB = [255, 0, 0],
	blue: RGB = [0, 0, 255];

function decode(bytes: Uint8Array, format: MagickFormat = MagickFormat.Png) {
	return MagickImage.create(bytes, new MagickReadSettings({ format }));
}
function sample(width: number, height: number, colors: readonly (RGB | RGBA)[]) {
	const png = new PNG({ width, height });
	for (let i = 0; i < width * height; i++) {
		const [r, g, b, a = 255] = colors[i % colors.length]!;
		png.data.set([r, g, b, a], i * 4);
	}
	return decode(PNG.sync.write(png));
}
function pixel(image: IMagickImage, x = 0, y = 0, mapping = "RGB") {
	return image.getPixels((pixels) => Array.from(pixels.toByteArray(x, y, 1, 1, mapping)!));
}
function extent(image: IMagickImage) {
	return [image.width, image.height];
}
function expectedRgb(actual: number[], expected: RGB, tolerance = 0) {
	assert.equal(actual.length, 3);
	for (const [i, channel] of expected.entries())
		assert.ok(Math.abs(actual[i]! - channel) <= tolerance, `${actual} should be near ${expected}`);
}
function encode(image: IMagickImage, format: MagickFormat = MagickFormat.Png) {
	return image.write(format, (bytes) => Uint8Array.from(bytes));
}

const specs = new Map(layerSpecs.map((spec) => [spec.id, spec]));
const covered = new Set<PrimitiveId>();
function fixture(input: IMagickImage, sources: Record<string, IMagickImage> = {}) {
	let images = MagickImageCollection.create();
	images.push(input);
	let pending: IMagickImage[] | undefined;
	const context = {
		image: () => images[0]!,
		collection: () => images,
		source: (id: string) => {
			assert.ok(Object.hasOwn(sources, id), "unavailable auxiliary image");
			return sources[id]!;
		},
		font: () => {
			throw Error("No fonts in layer tests");
		},
		checkExtent: (width: number, height: number, frames = 1) => {
			if (
				width < 1 ||
				height < 1 ||
				width > 16_384 ||
				height > 16_384 ||
				frames < 1 ||
				frames > 64 ||
				width * height * frames > 16_000_000
			)
				throw Error("fixture extent exceeds budget");
		},
		replaceImage: (copy: IMagickImage) => {
			pending = [decode(encode(copy))];
		},
		replaceCollection: (frames: Iterable<IMagickImage>) => {
			pending = [];
			for (const frame of frames) pending.push(decode(encode(frame)));
		},
	};
	const run = (name: string, args: Args = {}) => {
		const id = `image.${name}` as PrimitiveId;
		const spec = specs.get(id),
			handler = layerHandlers[id];
		assert.ok(spec && handler, id);
		validate(spec.args, args);
		try {
			const result = handler(context satisfies PrimitiveContext, args);
			validate(spec.result, result);
			if (pending) {
				images.dispose();
				images = MagickImageCollection.create();
				images.push(...pending);
				pending = undefined;
			}
			covered.add(id);
			return result;
		} finally {
			if (pending) for (const copy of pending) copy.dispose();
			pending = undefined;
		}
	};
	return {
		run,
		image: context.image,
		collection: context.collection,
		[Symbol.dispose]: () => {
			images.dispose();
			for (const source of Object.values(sources)) source.dispose();
		},
	};
}

it("uses closed schemas and valid discovery examples for layer primitives", () => {
	assert.equal(specs.size, layerSpecs.length);
	assert.deepEqual([...specs.keys()].sort(), Object.keys(layerHandlers).sort());
	for (const spec of layerSpecs) validate(spec.args, spec.example, spec.id);
	for (const [id, args] of [
		["image.fx", { expression: "u" }],
		["image.morphology", { method: "dilate", iterations: 1, kernel: "Diamond" }],
		["image.colorDecisionList", { xml: "<ColorCorrection/>" }],
		["image.composite", { source: "overlay.png", compose: "over", x: 0, y: 0 }],
		["image.composite", { source: "overlay", compose: "over", x: 0, y: 0, args: "1,2" }],
		["image.setProfile", { kind: "icc", source: "profile", bytes: [0] }],
		["image.getProfile", { kind: "exif" }],
		["image.setArtifact", { name: "compose:args", value: "proof" }],
		["image.getAttribute", { name: "exif:GPSLatitude" }],
	] as const)
		assert.throws(() => validate(specs.get(id)!.args, args), /field/);
});

it("maps RGB through CLUT and Hald sources, refusing wrong table shapes", () => {
	using ramp = fixture(sample(2, 1, [black, white]), { lookup: sample(2, 1, [white, black]) });
	ramp.run("clut", { source: "lookup" });
	assert.deepEqual(pixel(ramp.image(), 0), white);
	assert.deepEqual(pixel(ramp.image(), 1), black);
	using hald = fixture(sample(2, 1, [black, white]), {
		lookup: sample(8, 8, [[71, 84, 99]]),
		wrong: sample(8, 7, [red]),
	});
	assert.throws(() => hald.run("haldClut", { source: "wrong" }), /square Hald/);
	hald.run("haldClut", { source: "lookup" });
	assert.deepEqual(pixel(hald.image(), 0), [71, 84, 99]);
	assert.deepEqual(pixel(hald.image(), 1), [71, 84, 99]);
});

it("uses native colour correction, matrix mixing and evaluation without changing alpha", () => {
	using cdl = fixture(sample(1, 1, [[120, 80, 40, 130]]));
	cdl.run("colorDecisionList", { gain: [0.5, 1, 0.75] });
	expectedRgb(pixel(cdl.image()), [60, 80, 30], 1);
	assert.equal(pixel(cdl.image(), 0, 0, "RGBA")[3], 130);
	cdl.run("colorMatrix", { coefficients: [0, 0, 1, 0, 1, 0, 1, 0, 0] });
	expectedRgb(pixel(cdl.image()), [30, 80, 60], 1);
	assert.equal(pixel(cdl.image(), 0, 0, "RGBA")[3], 130);
	cdl.run("evaluate", { channel: "green", multiplier: 0.5 });
	expectedRgb(pixel(cdl.image()), [30, 40, 60], 1);
	assert.equal(pixel(cdl.image(), 0, 0, "RGBA")[3], 130);
});

it("composites at a pixel offset and a gravity anchor", () => {
	using edit = fixture(sample(4, 3, [black]), { overlay: sample(1, 1, [red]), corner: sample(1, 1, [blue]) });
	edit.run("composite", { source: "overlay", compose: "over", x: 1, y: 1 });
	edit.run("compositeGravity", { source: "corner", compose: "over", gravity: "southeast" });
	assert.deepEqual(pixel(edit.image(), 1, 1), red);
	assert.deepEqual(pixel(edit.image(), 3, 2), blue);
	assert.deepEqual(pixel(edit.image(), 0, 0), black);
});

it("applies a convolution, fixed-viewport distortion, and fixed FX formulas", () => {
	const grid = [black, black, black, black, white, black, black, black, black];
	using blur = fixture(sample(3, 3, grid));
	blur.run("convolve", { preset: "box-blur" });
	expectedRgb(pixel(blur.image(), 1, 1), [28, 28, 28], 1);
	using rotate = fixture(sample(3, 3, [red, black, black, black, black, black, black, black, blue]));
	rotate.image().page = new MagickGeometry(4, 5, 14, 14);
	rotate.run("distort", { degrees: 180 });
	assert.deepEqual(extent(rotate.image()), [3, 3]);
	const upper = pixel(rotate.image(), 0, 0),
		lower = pixel(rotate.image(), 2, 2);
	assert.ok(upper[2]! > 200 && upper[0]! < 15, `${upper}`);
	assert.ok(lower[0]! > 200 && lower[2]! < 15, `${lower}`);
	using fx = fixture(sample(1, 1, [[60, 90, 120, 77]]));
	fx.run("fx", { preset: "invert" });
	expectedRgb(pixel(fx.image()), [195, 165, 135], 1);
	assert.equal(pixel(fx.image(), 0, 0, "RGBA")[3], 77);
	fx.run("fx", { preset: "square" });
	expectedRgb(pixel(fx.image()), [149, 107, 71], 1);
});

it("fills connected pixels, with inverse fill stopping at a fixed boundary", () => {
	using normal = fixture(sample(5, 1, [white, white, black, white, white]));
	assert.throws(() => normal.run("floodFill", { color: "#FF0000", x: 5, y: 0 }), /outside/);
	normal.run("floodFill", { color: "#FF0000", x: 0, y: 0 });
	assert.deepEqual(pixel(normal.image(), 1), red);
	assert.deepEqual(pixel(normal.image(), 3), white);
	using inverse = fixture(sample(5, 1, [white, blue, black, blue, white]));
	inverse.run("inverseFloodFill", { color: "#FF0000", x: 0, y: 0, target: "#000000" });
	assert.deepEqual(pixel(inverse.image(), 1), red);
	assert.deepEqual(pixel(inverse.image(), 2), black);
	assert.deepEqual(pixel(inverse.image(), 3), blue);
});

it("uses reproducible k-means seeds and bounded morphology and dither presets", () => {
	using palette = fixture(
		sample(4, 1, [
			[24, 24, 24],
			[26, 26, 26],
			[210, 210, 210],
			[214, 214, 214],
		]),
	);
	assert.throws(() => palette.run("kmeans", { seeds: ["#ffffff", "#FFFFFF"], iterations: 3 }), /distinct/);
	palette.run("kmeans", { seeds: ["#000000", "#FFFFFF"], iterations: 3 });
	expectedRgb(pixel(palette.image(), 0), [25, 25, 25], 1);
	expectedRgb(pixel(palette.image(), 3), [212, 212, 212], 1);
	assert.equal(palette.image().totalColors, 2);
	using shape = fixture(sample(3, 3, [black, black, black, black, white, black, black, black, black]));
	shape.run("morphology", { method: "dilate", iterations: 1 });
	assert.deepEqual(pixel(shape.image(), 0, 1), white);
	assert.deepEqual(pixel(shape.image(), 0, 0), black);
	shape.run("morphology", { method: "erode", iterations: 1 });
	assert.deepEqual(pixel(shape.image(), 0, 1), black);
	assert.deepEqual(pixel(shape.image(), 1, 1), white);
	using dither = fixture(sample(4, 4, [[128, 128, 128]]));
	dither.run("orderedDither");
	const values = new Set(Array.from({ length: 16 }, (_, i) => pixel(dither.image(), i % 4, Math.floor(i / 4))[0]));
	assert.deepEqual(values, new Set([0, 255]));
});

it("only gets predefined metadata values and honours remove methods", () => {
	using edit = fixture(sample(1, 1, [red]));
	edit.image().setAttribute("comment", "unreviewed fixture text");
	edit.image().setArtifact(layerArtifact, "unreviewed fixture data");
	assert.deepEqual(edit.run("getAttribute", { name: "comment" }), { present: false });
	assert.deepEqual(edit.run("getArtifact", { name: layerArtifact }), { present: false });
	edit.run("setArtifact", { name: layerArtifact, value: "proof" });
	edit.run("setAttribute", { name: "comment", value: "draft" });
	assert.deepEqual(edit.run("getArtifact", { name: layerArtifact }), { present: true, value: "proof" });
	assert.deepEqual(edit.run("getAttribute", { name: "comment" }), { present: true, value: "draft" });
	edit.run("removeArtifact", { name: layerArtifact });
	edit.run("removeAttribute", { name: "comment" });
	assert.deepEqual(edit.run("getArtifact", { name: layerArtifact }), { present: false });
	assert.deepEqual(edit.run("getAttribute", { name: "comment" }), { present: false });
});

// Synthetic ICC v2 matrix/shaper profile with one common RGB gamma curve.
function profile(gamma: number, copyright?: string) {
	const xyz: [string, RGB][] = [
		["wtpt", [0.9642, 1, 0.8249]],
		["rXYZ", [0.4361, 0.2225, 0.0139]],
		["gXYZ", [0.3851, 0.7169, 0.0971]],
		["bXYZ", [0.1431, 0.0606, 0.7141]],
	];
	const count = copyright ? 8 : 7;
	const payload = 132 + count * 12;
	const curve = payload + xyz.length * 20;
	const text = curve + 16;
	const textLength = copyright ? 9 + copyright.length : 0;
	const bytes = Buffer.alloc(text + 4 * Math.ceil(textLength / 4));
	bytes.writeUInt32BE(bytes.length, 0);
	bytes.writeUInt32BE(0x02100000, 8);
	bytes.write("mntrRGB XYZ ", 12);
	bytes.writeUInt16BE(2000, 24);
	bytes.writeUInt16BE(1, 26);
	bytes.writeUInt16BE(1, 28);
	bytes.write("acsp", 36);
	bytes.writeUInt32BE(count, 128);
	for (const [i, value] of xyz[0]![1].entries()) bytes.writeInt32BE(Math.round(value * 65_536), 68 + i * 4);
	function tag(i: number, name: string, offset: number, length: number) {
		const key = 132 + i * 12;
		bytes.write(name, key);
		bytes.writeUInt32BE(offset, key + 4);
		bytes.writeUInt32BE(length, key + 8);
	}
	for (const [i, [name, values]] of xyz.entries()) {
		const offset = payload + i * 20;
		tag(i, name, offset, 20);
		bytes.write("XYZ ", offset);
		for (const [j, value] of values.entries()) bytes.writeInt32BE(Math.round(value * 65_536), offset + 8 + j * 4);
	}
	for (const [i, name] of ["rTRC", "gTRC", "bTRC"].entries()) tag(4 + i, name, curve, 14);
	bytes.write("curv", curve);
	bytes.writeUInt32BE(1, curve + 8);
	bytes.writeUInt16BE(Math.round(gamma * 256), curve + 12);
	if (copyright) {
		tag(7, "cprt", text, textLength);
		bytes.write("text", text);
		bytes.write(copyright, text + 8);
	}
	return bytes;
}

it("attaches, describes, transforms and removes authorised matrix ICC profiles", () => {
	const standard = sample(1, 1, [blue]),
		linear = sample(1, 1, [red]);
	const profile1 = profile(2),
		profile2 = profile(1);
	standard.setProfile("icc", profile(2, "private fixture description"));
	linear.setProfile("icc", profile(1, "another private fixture description"));
	using edit = fixture(
		sample(2, 1, [
			[128, 128, 128],
			[200, 80, 40],
		]),
		{ standard, linear, untagged: sample(1, 1, [red]) },
	);
	const kind = { kind: "icc" } as const;
	assert.deepEqual(edit.run("getColorProfile"), { present: false, bytes: 0 });
	assert.equal(edit.run("hasProfile", kind), false);
	assert.throws(() => edit.run("setProfile", { ...kind, source: "untagged" }), /matrix\/shaper/);
	edit.run("setProfile", { ...kind, source: "standard" });
	assert.equal(edit.run("hasProfile", kind), true);
	assert.deepEqual(edit.run("getColorProfile"), { present: true, bytes: profile1.length });
	assert.deepEqual(edit.run("getProfile", kind), { present: true, bytes: profile1.length });
	assert.deepEqual(Buffer.from(edit.image().getProfile("icc")!.data), profile1);
	assert.deepEqual(pixel(edit.image()), [128, 128, 128]);
	edit.run("transformColorSpace", { ...kind, source: "linear" });
	expectedRgb(pixel(edit.image()), [64, 64, 64], 2);
	assert.deepEqual(Buffer.from(edit.image().getProfile("icc")!.data), profile2);
	edit.run("removeProfile", kind);
	assert.deepEqual(edit.run("getProfile", kind), { present: false, bytes: 0 });
	assert.equal(edit.run("hasProfile", kind), false);
});

it("applies a same-size write mask and safely copies the mask callback image", () => {
	using edit = fixture(sample(2, 1, [red]), { mask: sample(2, 1, [white, black]), wrong: sample(1, 1, [white]) });
	assert.throws(() => edit.run("getWriteMask"), /existing write mask/);
	assert.throws(() => edit.run("setWriteMask", { source: "wrong" }), /dimensions/);
	edit.run("setWriteMask", { source: "mask" });
	edit.run("getWriteMask");
	assert.deepEqual(extent(edit.image()), [2, 1]);
	assert.deepEqual(pixel(edit.image(), 0), white);
	assert.deepEqual(pixel(edit.image(), 1), black);
});

it("embeds a small watermark and combines stereo channels from the right image", () => {
	using watermark = fixture(sample(4, 4, [black]), { mark: sample(2, 2, [white]), large: sample(3, 3, [white]) });
	assert.throws(() => watermark.run("stegano", { source: "large" }), /watermark exceeds/);
	watermark.run("stegano", { source: "mark" });
	assert.deepEqual(extent(watermark.image()), [4, 4]);
	const encoded = Array.from({ length: 16 }, (_, i) => pixel(watermark.image(), i % 4, Math.floor(i / 4)));
	assert.ok(encoded.flat().some((value) => value > 0) && encoded.flat().every((value) => value < 32));
	using stereo = fixture(sample(2, 1, [[180, 90, 50]]), { right: sample(2, 1, [[10, 30, 210]]) });
	stereo.run("stereo", { source: "right" });
	assert.deepEqual(pixel(stereo.image()), [180, 30, 210]);
});

it("copies callback results before release: clone, area, integral and palette", () => {
	using copy = fixture(sample(3, 2, [red, blue, black]));
	copy.run("clone");
	assert.deepEqual(extent(copy.image()), [3, 2]);
	assert.deepEqual(pixel(copy.image(), 1, 0), blue);
	assert.throws(() => copy.run("cloneArea", { x: 3, y: 0, width: 1, height: 1 }), /outside/);
	copy.run("cloneArea", { x: 1, y: 0, width: 2, height: 1 });
	assert.deepEqual(extent(copy.image()), [2, 1]);
	assert.deepEqual(pixel(copy.image(), 0, 0), blue);
	assert.deepEqual(pixel(copy.image(), 1, 0), black);
	using integral = fixture(sample(2, 2, [[12, 14, 16]]));
	integral.run("integral");
	assert.deepEqual(extent(integral.image()), [2, 2]);
	assert.deepEqual(pixel(integral.image(), 1, 1), [48, 56, 64]);
	using palette = fixture(sample(2, 2, [red, blue]));
	palette.run("uniqueColors");
	assert.deepEqual(extent(palette.image()), [2, 1]);
	assert.deepEqual([pixel(palette.image(), 0), pixel(palette.image(), 1)].sort(), [blue, red]);
	using large = fixture(sample(129, 128, [black]));
	assert.throws(() => large.run("uniqueColors"), /exceeds budget/);
});

it("copies RGB channels and grid tiles as separate bounded frames", () => {
	using channels = fixture(sample(2, 1, [[21, 65, 99]]));
	channels.run("separate");
	assert.deepEqual(
		Array.from(channels.collection(), (plane) => pixel(plane)),
		[
			[21, 21, 21],
			[65, 65, 65],
			[99, 99, 99],
		],
	);
	using tiles = fixture(sample(3, 2, [black, red, blue, blue, red, black]));
	tiles.image().page = new MagickGeometry(4, 5, 30, 20);
	tiles.run("cropToTiles", { width: 2, height: 1 });
	assert.deepEqual(Array.from(tiles.collection(), extent), [
		[2, 1],
		[1, 1],
		[2, 1],
		[1, 1],
	]);
	assert.deepEqual(
		Array.from(tiles.collection(), (tile) => pixel(tile)),
		[black, blue, blue, black],
	);
	using tooMany = fixture(sample(9, 9, [black]));
	assert.throws(() => tooMany.run("cropToTiles", { width: 1, height: 1 }), /exceeds budget/);
});

it("qualifies each advertised layer primitive in a real-WASM case", () => {
	assert.deepEqual([...covered].sort(), [...specs.keys()].sort());
});
