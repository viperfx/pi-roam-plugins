import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { magickRunner } from "../../run-codec.ts";

const real = magickRunner(fileURLToPath(new URL("../../", import.meta.url)));
const fixture = new PNG({ width: 8, height: 6 });
for (let y = 0; y < fixture.height; y++)
	for (let x = 0; x < fixture.width; x++) fixture.data.set([x * 26, y * 34, 128, 255], (y * fixture.width + x) * 4);
const input = PNG.sync.write(fixture);

it("runs a sequential Magick pipeline and checks the geometry and pixels", async () => {
	const result = await real(
		{
			action: "magick",
			inputs: [{ type: "png", length: input.length }],
			sources: [],
			format: "png",
			steps: [
				{ op: "image.crop", args: { x: 1, y: 1, width: 5, height: 3 } },
				{ op: "image.flop", args: {} },
				{ op: "image.transpose", args: {} },
				{ op: "image.resetPage", args: {} },
				{ op: "image.strip", args: {} },
			],
		},
		[input],
		undefined,
	);
	assert.deepEqual([result.width, result.height, result.frames], [3, 5, 1]);
	const raster = PNG.sync.read(Buffer.from(result.bytes!));
	assert.deepEqual([...raster.data.subarray(0, 4)], [130, 34, 128, 255]);
	assert.deepEqual([...raster.data.subarray(-4)], [26, 102, 128, 255]);
});

it("qualifies rotation, flip, transverse, resize and trim, and checks a generated canvas", async () => {
	const result = await real(
		{
			action: "magick",
			inputs: [{ type: "png", length: input.length }],
			sources: [],
			format: "png",
			steps: [
				{ op: "image.flip", args: {} },
				{ op: "image.transverse", args: {} },
				{ op: "image.rotate", args: { degrees: 90 } },
				{ op: "image.resize", args: { width: 4, height: 3 } },
			],
		},
		[input],
		undefined,
	);
	assert.deepEqual([result.width, result.height], [4, 3]);
	const pixels = PNG.sync.read(Buffer.from(result.bytes!)).data;
	assert.notEqual(pixels[0], pixels.at(-4));
	const canvas = await real(
		{
			action: "magick",
			inputs: [],
			sources: [],
			canvas: { width: 6, height: 5, color: "#c02080" },
			format: "png",
			steps: [{ op: "image.trim", args: {} }],
		},
		[],
		undefined,
	);
	assert.deepEqual([canvas.width, canvas.height], [1, 1]);
});

it("auto-orients a JPEG from its actual orientation tag", async () => {
	const encoded = await real(
		{
			action: "magick",
			inputs: [{ type: "png", length: input.length }],
			sources: [],
			format: "jpeg",
			steps: [{ op: "image.strip", args: {} }],
		},
		[input],
		undefined,
	);
	const exif = Buffer.from([
		255, 225, 0, 34, 69, 120, 105, 102, 0, 0, 73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0,
		0, 0, 0,
	]);
	const jpeg = Buffer.from(encoded.bytes!);
	const oriented = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
	const result = await real(
		{
			action: "magick",
			inputs: [{ type: "jpeg", length: oriented.length }],
			sources: [],
			format: "png",
			steps: [{ op: "image.autoOrient", args: {} }],
		},
		[oriented],
		undefined,
	);
	assert.deepEqual([result.width, result.height], [6, 8]);
});

it("runs each extended geometry adapter against real pixels and the pinned codec", { timeout: 90_000 }, async () => {
	const { geometrySpecs } = await import("../../magick/geometry.ts");
	const dimensions: Record<string, [number, number]> = {
		adaptiveResize: [5, 4],
		affineTransform: [12, 6],
		border: [12, 8],
		chop: [6, 5],
		chopHorizontal: [6, 6],
		chopVertical: [8, 5],
		deskew: [10, 8],
		extent: [10, 9],
		frame: [16, 12],
		liquidRescale: [7, 5],
		magnify: [16, 12],
		minify: [4, 3],
		resample: [16, 12],
		roll: [8, 6],
		sample: [4, 3],
		scale: [4, 3],
		shave: [6, 4],
		shear: [11, 6],
		splice: [10, 7],
		thumbnail: [4, 3],
	};
	for (const [name, size] of Object.entries(dimensions)) {
		const spec = geometrySpecs.find(({ id }) => id === `image.${name}`)!;
		const result = await real(
			{
				action: "magick",
				inputs: [{ type: "png", length: input.length }],
				sources: [],
				format: "png",
				steps: [{ op: spec.id, args: spec.example }],
			},
			[input],
			undefined,
		);
		assert.deepEqual([result.width, result.height], size, name);
		const pixels = PNG.sync.read(Buffer.from(result.bytes!)).data;
		assert.ok(
			pixels.some((component) => component > 0),
			name,
		);
		if (name === "roll") assert.deepEqual([...pixels.subarray(0, 4)], [156, 170, 128, 255]);
		if (name === "border" || name === "extent")
			assert.deepEqual([...pixels.subarray(0, 4)], name === "border" ? [251, 204, 204, 255] : [255, 255, 255, 255]);
		if (name === "deskew")
			assert.equal(typeof (result.measurements?.[0]?.value as { angle?: number })?.angle, "number");
	}
});

it("runs the remaining small geometry effects and removes an actual write mask", { timeout: 60_000 }, async () => {
	const { geometrySpecs } = await import("../../magick/geometry.ts");
	const dimensions: Record<string, [number, number]> = {
		houghLine: [8, 6],
		implode: [8, 6],
		lower: [8, 6],
		raise: [8, 6],
		shadow: [12, 10],
		swirl: [8, 6],
		wave: [8, 10],
	};
	for (const [name, size] of Object.entries(dimensions)) {
		const spec = geometrySpecs.find(({ id }) => id === `image.${name}`)!;
		const result = await real(
			{
				action: "magick",
				inputs: [{ type: "png", length: input.length }],
				sources: [],
				format: "png",
				steps: [{ op: spec.id, args: spec.example }],
			},
			[input],
			undefined,
		);
		assert.deepEqual([result.width, result.height], size, name);
		const pixels = PNG.sync.read(Buffer.from(result.bytes!)).data;
		assert.notDeepEqual(pixels, fixture.data, name);
		if (name === "wave" || name === "shadow") assert.ok(pixels.some((value, i) => i % 4 === 3 && value < 255));
	}
	const mask = new PNG({ width: 8, height: 6 });
	mask.data.fill(255);
	const maskBytes = PNG.sync.write(mask);
	const common = {
		action: "magick" as const,
		inputs: [{ type: "png" as const, length: input.length }],
		sources: [{ id: "mask", type: "png" as const, length: maskBytes.length }],
		format: "png" as const,
	};
	const steps = [{ op: "image.setWriteMask" as const, args: { source: "mask" } }];
	const masked = await real(
		{ ...common, steps: [...steps, { op: "image.negate", args: {} }] },
		[input, maskBytes],
		undefined,
	);
	const unmasked = await real(
		{ ...common, steps: [...steps, { op: "image.removeWriteMask", args: {} }, { op: "image.negate", args: {} }] },
		[input, maskBytes],
		undefined,
	);
	assert.deepEqual(PNG.sync.read(Buffer.from(masked.bytes!)).data, fixture.data);
	const updated = PNG.sync.read(Buffer.from(unmasked.bytes!)).data;
	assert.deepEqual([...updated.subarray(0, 4)], [255, 255, 127, 255]);
});
