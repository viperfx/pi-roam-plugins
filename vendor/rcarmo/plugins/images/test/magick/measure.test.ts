import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { type IMagickImage, ImageMagick, MagickFormat } from "@imagemagick/magick-wasm";
import { PNG } from "pngjs";
import { initialiseMagick } from "../../codec/magick-runtime.ts";
import { measureHandlers } from "../../codec/primitive-measure.ts";
import type { PrimitiveContext } from "../../codec/primitives-api.ts";
import { measureSpecs } from "../../magick/measure.ts";
import { type Args, type PrimitiveId, validate } from "../../magick/spec.ts";

function run(image: IMagickImage, id: PrimitiveId, args: Args = {}, aux?: IMagickImage) {
	const spec = measureSpecs.find((entry) => entry.id === id);
	const handler = measureHandlers[id];
	assert.ok(spec && handler, id);
	const unexpected = () => {
		throw Error("Unexpected codec context method");
	};
	const ctx: PrimitiveContext = {
		image: () => image,
		checkExtent: (width, height) => assert.ok(width * height > 0 && width * height <= 16_000_000),
		collection: unexpected,
		source: (id) => {
			assert.equal(id, "ref");
			assert.ok(aux);
			return aux;
		},
		font: unexpected,
		replaceImage: unexpected,
		replaceCollection: unexpected,
	};
	validate(spec.args, args);
	const result = handler(ctx, args);
	validate(spec.result, result, "result");
	return result;
}

function png(width: number, height: number, color: (index: number) => number[], colorType: 0 | 2 | 6 = 6) {
	const raster = new PNG({ width, height });
	for (let i = 0; i < width * height; i++) raster.data.set(color(i), i * 4);
	return PNG.sync.write(raster, { colorType });
}

const palette = Buffer.from("R0lGODlhAgABAIABAP8AAAAA/yH5BAEAAAEALAAAAAACAAEAAAICRAoAOw==", "base64");
const black = () => [0, 0, 0, 255];
const white = () => [255, 255, 255, 255];
const pattern = () => png(4, 3, (i) => [80 + i, 40 + i, 108 - i, i ? 255 : 100]);
const diagonal = () => png(4, 3, (i) => (i === 0 || i === 5 || i === 10 ? black() : white()), 0);
const inspectBytes = (image: IMagickImage) =>
	image.getPixels((pixels) => Array.from(pixels.toByteArray(0, 0, image.width, image.height, "RGBA")!));

describe("bounded Magick measurement primitives", () => {
	before(async () => {
		await initialiseMagick();
	});

	it("reports scalar compare distortion without modifying the inspected frame", () => {
		ImageMagick.read(png(2, 2, black, 2), MagickFormat.Png, (image) => {
			const before = inspectBytes(image);
			const args = { source: "ref" };
			assert.equal(run(image, "image.compare", args, image), 0);
			ImageMagick.read(
				png(2, 2, () => [255, 0, 0, 255], 2),
				MagickFormat.Png,
				(ref) => {
					assert.equal(run(image, "image.compare", { ...args, metric: "meanAbsolute" }, ref), 1 / 3);
					assert.equal(run(image, "image.compare", args, ref), Math.sqrt(1 / 3));
				},
			);
			ImageMagick.read(png(1, 2, black, 2), MagickFormat.Png, (ref) => {
				assert.throws(() => run(image, "image.compare", args, ref), /equal dimensions/);
			});
			assert.deepEqual(inspectBytes(image), before);
		});
	});

	it("labels connected components and returns their bounds and areas", () => {
		ImageMagick.read(diagonal(), MagickFormat.Png, (image) => {
			assert.deepEqual(run(image, "image.connectedComponents", { connectivity: "eight" }), {
				componentCount: 2,
				components: [
					{ id: 1, area: 9, x: 0, y: 0, width: 4, height: 3, centroidX: 5 / 3, centroidY: 1 },
					{ id: 0, area: 3, x: 0, y: 0, width: 3, height: 3, centroidX: 1, centroidY: 1 },
				],
			});
			const result = inspectBytes(image);
			assert.deepEqual(result.slice(0, 8), [0, 0, 0, 255, 1, 1, 1, 255]);
		});
		ImageMagick.read(diagonal(), MagickFormat.Png, (image) => {
			const report = run(image, "image.connectedComponents") as { componentCount: number };
			assert.equal(report.componentCount, 5);
		});
	});

	it("enforces component and histogram allocation limits and caps both projections", () => {
		ImageMagick.read(
			png(16, 16, (i) => [i, 120, 240, 255]),
			MagickFormat.Png,
			(image) => {
				const histogram = run(image, "image.histogram") as { distinctColors: number; entries: unknown[] };
				assert.equal(histogram.distinctColors, 256);
				assert.equal(histogram.entries.length, 48);
				assert.deepEqual(histogram.entries[0], { color: "#0078f0ff", count: 1 });
				const report = run(image, "image.connectedComponents") as { componentCount: number; components: unknown[] };
				assert.equal(report.componentCount, 256);
				assert.equal(report.components.length, 24);
				assert.deepEqual(report.components[0], {
					id: 0,
					area: 1,
					x: 0,
					y: 0,
					width: 1,
					height: 1,
					centroidX: 0,
					centroidY: 0,
				});
			},
		);
		ImageMagick.read(png(65, 64, black), MagickFormat.Png, (image) => {
			assert.throws(() => run(image, "image.connectedComponents"), /at most 256/);
			assert.throws(() => run(image, "image.histogram"), /at most 4096/);
		});
	});

	it("computes the bit depth independently of the stored depth", () => {
		ImageMagick.read(palette, MagickFormat.Gif, (image) => {
			assert.equal(image.depth, 8);
			assert.equal(run(image, "image.determineBitDepth"), 1);
		});
		ImageMagick.read(pattern(), MagickFormat.Png, (image) => {
			assert.equal(run(image, "image.determineBitDepth"), 8);
		});
	});

	it("returns only predefined format summaries and a safe string projection", () => {
		ImageMagick.read(pattern(), MagickFormat.Png, (image) => {
			assert.equal(run(image, "image.formatExpression"), "4x3");
			assert.equal(run(image, "image.formatExpression", { preset: "format" }), "PNG");
			assert.equal(run(image, "image.formatExpression", { preset: "depth" }), "8");
			assert.equal(run(image, "image.toString"), "PNG 4x3, 8-bit, alpha");
			assert.throws(() => run(image, "image.formatExpression", { expression: "%w" }), /Unexpected field/);
		});
	});

	it("reads exactly one valid palette entry and refuses invalid or non-indexed access", () => {
		ImageMagick.read(palette, MagickFormat.Gif, (image) => {
			assert.equal(run(image, "image.getColormapColor", { index: 0 }), "#ff0000ff");
			assert.throws(() => run(image, "image.getColormapColor", { index: 2 }), /outside/);
		});
		ImageMagick.read(pattern(), MagickFormat.Png, (image) => {
			assert.throws(() => run(image, "image.getColormapColor", { index: 0 }), /outside/);
		});
	});

	it("reports color frequencies and composite and channel statistics", () => {
		ImageMagick.read(diagonal(), MagickFormat.Png, (image) => {
			assert.deepEqual(run(image, "image.histogram"), {
				distinctColors: 2,
				entries: [
					{ color: "#ffffffff", count: 9 },
					{ color: "#000000ff", count: 3 },
				],
			});
			const stats = run(image, "image.statistics") as {
				composite: { mean: number };
				channels: { channel: number; depth: number; min: number; max: number; mean: number }[];
			};
			assert.equal(stats.composite.mean, 191.25);
			assert.equal(stats.channels.length, 1);
			const { channel, depth, min, max, mean } = stats.channels[0]!;
			assert.deepEqual({ channel, depth, min, max, mean }, { channel: 0, depth: 1, min: 0, max: 255, mean: 191.25 });
		});
	});

	it("projects finite, deterministic perceptual hash moments in the two fixed color spaces", () => {
		ImageMagick.read(pattern(), MagickFormat.Png, (image) => {
			const hash = run(image, "image.perceptualHash") as { red: { xyy: number[]; hsb: number[] } };
			assert.ok(Math.abs(hash.red.xyy[0]! - 0.2526407858440028) < 1e-8);
			assert.notDeepEqual(hash.red.xyy, hash.red.hsb);
			assert.deepEqual(run(image, "image.perceptualHash"), hash);
		});
	});
});
