import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { type IMagickImage, ImageMagick, MagickFormat } from "@imagemagick/magick-wasm";
import { PNG } from "pngjs";
import { initialiseMagick } from "../../codec/magick-runtime.ts";
import { pixelsHandlers } from "../../codec/primitive-pixels.ts";
import type { PrimitiveContext } from "../../codec/primitives-api.ts";
import { pixelsSpecs } from "../../magick/pixels.ts";
import { type Args, type PrimitiveId, validate } from "../../magick/spec.ts";

function run(image: IMagickImage, id: PrimitiveId, args: Args) {
	const spec = pixelsSpecs.find((entry) => entry.id === id);
	const handler = pixelsHandlers[id];
	assert.ok(spec && handler, id);
	const unexpected = () => {
		throw Error("Unexpected access outside the active frame");
	};
	const ctx: PrimitiveContext = {
		image: () => image,
		checkExtent: (width, height) => assert.deepEqual([width, height], [image.width, image.height]),
		collection: unexpected,
		source: unexpected,
		font: unexpected,
		replaceImage: unexpected,
		replaceCollection: unexpected,
	};
	validate(spec.args, args);
	const result = handler(ctx, args);
	validate(spec.result, result, "result");
	return result;
}

function rgba(width = 4, height = 3) {
	const png = new PNG({ width, height });
	for (let i = 0; i < width * height; i++)
		png.data.set([80 + (i % 16), 40 + (i % 16), 108 - (i % 16), i ? 255 : 100], i * 4);
	return PNG.sync.write(png);
}

const palette = Buffer.from("R0lGODlhAgABAIABAP8AAAAA/yH5BAEAAAEALAAAAAACAAEAAAICRAoAOw==", "base64");

describe("bounded Magick pixel primitives", () => {
	before(async () => {
		await initialiseMagick();
	});

	it("copies getArea and getReadOnlyArea rectangles in native channel order", () => {
		ImageMagick.read(rgba(), MagickFormat.Png, (image) => {
			const args = { x: 1, y: 0, width: 2, height: 2 };
			const expected = [81, 41, 107, 255, 82, 42, 106, 255, 85, 45, 103, 255, 86, 46, 102, 255];
			assert.deepEqual(run(image, "pixels.getArea", args), expected);
			assert.deepEqual(run(image, "pixels.getReadOnlyArea", args), expected);
		});
	});

	it("reads color and raw samples and maps present or absent native channels", () => {
		ImageMagick.read(rgba(), MagickFormat.Png, (image) => {
			assert.equal(run(image, "pixels.getChannelIndex", { channel: "alpha" }), 3);
			assert.equal(run(image, "pixels.getChannelIndex", { channel: "index" }), -1);
			assert.deepEqual(run(image, "pixels.getPixel", { x: 0, y: 0 }), [80, 40, 108, 100]);
			assert.equal(run(image, "pixels.getColor", { x: 0, y: 0 }), "#50286c64");
		});
		ImageMagick.read(palette, MagickFormat.Gif, (image) => {
			assert.equal(run(image, "pixels.getChannelIndex", { channel: "index" }), 4);
			assert.deepEqual(run(image, "pixels.getPixel", { x: 1, y: 0 }), [0, 0, 255, 0, 1]);
			assert.equal(run(image, "pixels.getColor", { x: 1, y: 0 }), "#0000ff00");
		});
	});

	it("exports only the approved byte mappings via image.getPixels and pixels.toByteArray", () => {
		ImageMagick.read(rgba(), MagickFormat.Png, (image) => {
			assert.deepEqual(run(image, "image.getPixels", { width: 1, height: 1 }), [80, 40, 108, 100]);
			assert.deepEqual(
				run(image, "pixels.toByteArray", { width: 2, height: 1, mapping: "RGB" }),
				[80, 40, 108, 81, 41, 107],
			);
			assert.deepEqual(run(image, "pixels.toByteArray", { width: 1, height: 1, mapping: "I" }), [53]);
			assert.throws(() => run(image, "pixels.toByteArray", { width: 1, height: 1, mapping: "BGR" }), /mapping/);
		});
	});

	it("sets one pixel or a multi-row area without changing other pixels or previous read snapshots", () => {
		ImageMagick.read(rgba(), MagickFormat.Png, (image) => {
			const point = { x: 0, y: 0 };
			const previous = run(image, "pixels.getPixel", point);
			assert.equal(run(image, "pixels.setPixel", { ...point, samples: [5, 6, 7, 8] }), null);
			const rect = { x: 1, y: 1, width: 2, height: 2 };
			const samples = [21, 22, 23, 24, 31, 32, 33, 34, 41, 42, 43, 44, 51, 52, 53, 54];
			assert.equal(run(image, "pixels.setArea", { ...rect, samples }), null);
			assert.deepEqual(run(image, "pixels.getReadOnlyArea", rect), samples);
			assert.deepEqual(run(image, "pixels.getPixel", point), [5, 6, 7, 8]);
			assert.deepEqual(run(image, "pixels.getPixel", { x: 1, y: 0 }), [81, 41, 107, 255]);
			assert.deepEqual(previous, [80, 40, 108, 100]);
		});
	});

	it("rejects out-of-frame, oversized, mismatched and indexed writes", () => {
		ImageMagick.read(rgba(17, 16), MagickFormat.Png, (image) => {
			assert.throws(() => run(image, "pixels.getArea", { x: 16, y: 0, width: 2, height: 1 }), /outside/);
			assert.throws(() => run(image, "pixels.getPixel", { x: 0, y: 16 }), /outside/);
			assert.throws(() => run(image, "image.getPixels", { width: 17, height: 16 }), /1,024-sample/);
			assert.throws(() => run(image, "pixels.setPixel", { x: 0, y: 0, samples: [1, 2, 3] }), /exactly 4/);
			assert.throws(() => run(image, "pixels.setArea", { width: 2, height: 1, samples: [256] }), /samples/);
			assert.deepEqual(run(image, "pixels.getPixel", { x: 0, y: 0 }), [80, 40, 108, 100]);
		});
		ImageMagick.read(palette, MagickFormat.Gif, (image) => {
			assert.throws(() => run(image, "pixels.setPixel", { x: 0, y: 0, samples: [1, 2, 3, 4, 0] }), /direct-color/);
			assert.equal(run(image, "pixels.getColor", { x: 0, y: 0 }), "#ff0000ff");
		});
	});
});
