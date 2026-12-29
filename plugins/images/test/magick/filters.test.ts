import assert from "node:assert/strict";
import { before, it } from "node:test";
import { type IMagickImage, ImageMagick, MagickFormat } from "@imagemagick/magick-wasm";
import { PNG } from "pngjs";
import { initialiseMagick } from "../../codec/magick-runtime.ts";
import { filtersHandlers } from "../../codec/primitive-filters.ts";
import { filtersSpecs } from "../../magick/filters.ts";
import { type Args, type PrimitiveId, validate } from "../../magick/spec.ts";

before(() => initialiseMagick());

// A bright impulse, texture and a pronounced vertical edge make different effects measurable.
function makeFixture(size = 32, alpha = 255) {
	const png = new PNG({ width: size, height: size });
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const v = x === 16 && y === 16 ? 255 : x < 16 ? 35 + ((x * 2 + y * 3) % 25) : 155 + ((x * 2 + y * 3) % 31);
			png.data.set([v, v, v, alpha], (x + y * size) * 4);
		}
	}
	return PNG.sync.write(png);
}
const fixture = makeFixture();
const no = () => {
	throw Error("Filters do not use other images or fonts");
};
const bytes = (frame: IMagickImage) =>
	frame.getPixels((p) => p.toByteArray(0, 0, frame.width, frame.height, "RGBA")!.slice());
const red = (out: Uint8Array, x: number, y: number) => out[(x + y * 32) * 4]!;
const reds = (out: Uint8Array) => out.filter((_, i) => i % 4 === 0);
const unique = (out: Uint8Array) => new Set(reds(out)).size;
const grayscale = (out: Uint8Array) => reds(out).every((v, i) => v === out[i * 4 + 1] && v === out[i * 4 + 2]);
const opaque = (out: Uint8Array) => out.every((v, i) => i % 4 !== 3 || v === 255);

function run(id: PrimitiveId, frame: IMagickImage, args?: Args, maxSide = 128): void {
	const spec = filtersSpecs.find((entry) => entry.id === id)!;
	const values = args ?? spec.example;
	validate(spec.args, values);
	const { width, height } = frame;
	let checks = 0;
	const result = filtersHandlers[id]!(
		{
			image: () => frame,
			collection: no,
			source: no,
			font: no,
			replaceImage: no,
			replaceCollection: no,
			checkExtent: (w, h, frames) => {
				assert.equal(frames, 1);
				assert.ok(w <= maxSide && h <= maxSide, "filter extent exceeds the fixture budget");
				checks++;
			},
		},
		values,
	);
	assert.equal(checks, id === "image.sketch" || id === "image.clahe" ? 2 : 1);
	assert.equal(result, null);
	assert.deepEqual([frame.width, frame.height], [width, height]);
}

const checks: Record<string, (out: Uint8Array, original: Uint8Array) => void> = {
	"image.adaptiveBlur": (out) => assert.ok(red(out, 16, 16) < 160 && opaque(out)),
	"image.adaptiveSharpen": (out) => assert.ok(red(out, 16, 5) > 180 && opaque(out)),
	"image.adaptiveThreshold": (out) => {
		assert.deepEqual([...new Set(reds(out))].sort(), [0, 255]);
		assert.ok(opaque(out));
	},
	"image.addNoise": (out, original) => {
		// Random sample values are not part of the contract. Check colour diversity and unchanged alpha.
		assert.ok(unique(out) > unique(original) + 32);
		assert.ok(opaque(out));
	},
	"image.bilateralBlur": (out) => assert.ok(red(out, 0, 0) > 35 && red(out, 16, 16) === 255),
	"image.blur": (out) => assert.ok(red(out, 16, 16) < 180 && red(out, 15, 16) > 70),
	"image.cannyEdge": (out) => assert.deepEqual([red(out, 0, 0), red(out, 15, 16), red(out, 16, 16)], [0, 255, 0]),
	"image.charcoal": (out) => assert.ok(grayscale(out) && red(out, 0, 0) === 255 && red(out, 16, 5) < 100),
	"image.clahe": (out, original) => assert.ok(unique(out) > unique(original) && red(out, 4, 2) > 60),
	"image.despeckle": (out) => assert.ok(red(out, 16, 16) > 200 && red(out, 16, 16) < 255),
	"image.edge": (out) => assert.ok(red(out, 0, 0) === 0 && red(out, 17, 16) === 255 && opaque(out)),
	"image.emboss": (out) => assert.deepEqual([red(out, 15, 16), red(out, 16, 16)], [0, 255]),
	"image.gaussianBlur": (out) => assert.ok(red(out, 16, 16) < 170 && red(out, 15, 16) > 70),
	"image.kuwahara": (out) => assert.ok(red(out, 16, 16) < 180 && red(out, 20, 6) > 160),
	"image.meanShift": (out) => assert.ok(red(out, 0, 0) > 35 && red(out, 16, 16) === 255),
	"image.medianFilter": (out) => assert.equal(red(out, 16, 16), 172),
	"image.motionBlur": (out) => assert.ok(red(out, 16, 16) > 200 && red(out, 15, 16) > 75),
	"image.oilPaint": (out) => assert.ok(red(out, 16, 16) < 100 && red(out, 17, 16) > 140),
	"image.reduceNoise": (out) => assert.equal(red(out, 16, 16), 172),
	"image.rotationalBlur": (out) => assert.ok(red(out, 16, 5) < 150 && red(out, 16, 16) === 255),
	"image.selectiveBlur": (out) => assert.ok(red(out, 0, 0) > 35 && red(out, 16, 16) === 255),
	"image.shade": (out) => assert.ok(red(out, 16, 16) < 80 && red(out, 5, 20) < 50),
	"image.shadeGrayscale": (out) => assert.ok(grayscale(out) && red(out, 0, 0) > 150 && red(out, 16, 16) < 80),
	"image.sharpen": (out) => assert.ok(red(out, 16, 5) > 195 && red(out, 15, 16) < 10),
	"image.sketch": (out) => {
		assert.ok(grayscale(out) && opaque(out));
		assert.ok(reds(out).filter((v) => v === 255).length > 128);
		assert.ok(unique(out) > 20);
	},
	"image.spread": (out, original) => {
		const originalShades = new Set(reds(original));
		assert.ok(reds(out).every((v) => originalShades.has(v)) && grayscale(out) && opaque(out));
		assert.ok(out.filter((v, i) => v !== original[i]).length > 128);
	},
	"image.unsharpMask": (out) => assert.ok(red(out, 16, 5) > 195 && red(out, 15, 16) < 10),
	"image.vignette": (out) => assert.deepEqual([red(out, 0, 0), red(out, 16, 16)], [255, 255]),
	"image.waveletDenoise": (out) => assert.ok(red(out, 0, 0) > 40 && red(out, 16, 16) < 250),
};

it("declares exactly the filter adapters covered by real-WASM tests", () => {
	const ids = Object.keys(checks).sort();
	assert.deepEqual(filtersSpecs.map(({ id }) => id).sort(), ids);
	assert.deepEqual(Object.keys(filtersHandlers).sort(), ids);
});
for (const spec of filtersSpecs) {
	it(`${spec.id} applies its filter in pinned WASM`, () => {
		ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
			const original = bytes(frame);
			run(spec.id, frame);
			checks[spec.id]!(bytes(frame), original);
		});
	});
}

it("refuses out-of-schema filters and invalid relational arguments", () => {
	ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
		assert.throws(() => run("image.blur", frame, { radius: 99, sigma: 1 }), /Invalid image primitive field/);
		assert.throws(() => run("image.addNoise", frame, { type: "Uniform", attenuate: 1, seed: 1 }), /Unexpected field/);
		assert.throws(() => run("image.medianFilter", frame, { size: 4 }), /must be odd/);
		assert.throws(() => run("image.cannyEdge", frame, { radius: 2, sigma: 1, lower: 35, upper: 10 }), /Lower Canny/);
		assert.throws(() => run("image.vignette", frame, { radius: 2, sigma: 1, x: 16, y: 1 }), /non-empty oval/);
		assert.throws(
			() => run("image.clahe", frame, { tileWidth: 48, tileHeight: 16, bins: 64, clipLimit: 2 }),
			/tiles cannot exceed/,
		);
	});
});

it("preflights padded CLAHE and sketch intermediate extents and iterative neighbourhood work", () => {
	ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
		const original = bytes(frame);
		assert.throws(() => run("image.sketch", frame, undefined, 32), /extent exceeds/);
		assert.throws(
			() => run("image.clahe", frame, { tileWidth: 13, tileHeight: 13, bins: 32, clipLimit: 2 }, 32),
			/extent exceeds/,
		);
		assert.deepEqual(bytes(frame), original);
	});
	ImageMagick.read(makeFixture(128), MagickFormat.Png, (frame) => {
		const original = bytes(frame);
		assert.throws(() => run("image.meanShift", frame, { width: 9, height: 9, colorDistance: 30 }), /work budget/);
		assert.deepEqual(bytes(frame), original);
	});
});

it("refuses alpha-sensitive edge filters on transparent frames without mutating pixels", () => {
	ImageMagick.read(makeFixture(32, 180), MagickFormat.Png, (frame) => {
		const original = bytes(frame);
		for (const id of ["image.adaptiveBlur", "image.adaptiveSharpen", "image.edge"] as const) {
			assert.throws(() => run(id, frame), /requires an opaque frame/);
		}
		assert.deepEqual(bytes(frame), original);
	});
});
