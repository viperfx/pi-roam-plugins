import assert from "node:assert/strict";
import { before, it } from "node:test";
import { AlphaAction, type IMagickImage, ImageMagick, MagickColor, MagickFormat } from "@imagemagick/magick-wasm";
import { PNG } from "pngjs";
import { initialiseMagick } from "../../codec/magick-runtime.ts";
import { colourHandlers } from "../../codec/primitive-colour.ts";
import { colourSpecs } from "../../magick/colour.ts";
import { type Args, type PrimitiveId, validate } from "../../magick/spec.ts";

before(() => initialiseMagick());

const bands = [
	[16, 16, 16, 255],
	[60, 60, 60, 64],
	[100, 100, 100, 0],
	[150, 150, 150, 255],
	[198, 92, 42, 255],
	[45, 128, 212, 255],
	[235, 235, 235, 255],
	[211, 211, 211, 255],
];
const raster = new PNG({ width: 32, height: 32 });
for (let i = 0; i < raster.width * raster.height; i++) raster.data.set(bands[Math.floor((i % 32) / 4)]!, 4 * i);
const fixture = PNG.sync.write(raster);
const no = () => {
	throw Error("Colour primitives do not use other images or fonts");
};
const bytes = (frame: IMagickImage) =>
	frame.getPixels((p) => p.toByteArray(0, 0, frame.width, frame.height, "RGBA")!.slice());
const pixel = (out: Uint8Array, band: number) => Array.from(out.slice(band * 16, band * 16 + 4));
const red = (out: Uint8Array, band: number) => pixel(out, band)[0]!;
const alpha = (out: Uint8Array, band: number) => pixel(out, band)[3]!;
const rgb = (out: Uint8Array, band: number) => pixel(out, band).slice(0, 3);
const range = (out: Uint8Array) => [...new Set(out.filter((_, i) => i % 4 === 0))].sort((a, b) => a - b);
const colors = (out: Uint8Array) => new Set(Array.from({ length: 8 }, (_, i) => pixel(out, i).join(","))).size;
const bw = (out: Uint8Array) => assert.deepEqual(range(out), [0, 255]);

function run(id: PrimitiveId, frame: IMagickImage, args?: Args): void {
	const spec = colourSpecs.find((entry) => entry.id === id)!;
	const values = args ?? spec.example;
	validate(spec.args, values);
	let checked = false;
	const result = colourHandlers[id]!(
		{
			image: () => frame,
			collection: no,
			source: no,
			font: no,
			replaceImage: no,
			replaceCollection: no,
			checkExtent: (w, h, frames) => {
				assert.deepEqual([w, h, frames], [32, 32, 1]);
				checked = true;
			},
		},
		values,
	);
	assert.ok(checked);
	assert.equal(result, null);
	assert.deepEqual([frame.width, frame.height], [32, 32]);
}

// One effect assertion per advertised method, using the same sample bands on fresh frames.
type Check = {
	verify: (out: Uint8Array, original: Uint8Array) => void;
	args?: Args;
	prepare?: (frame: IMagickImage) => void;
};
const checks: Record<string, Check> = {
	"image.alpha": { verify: (out) => assert.equal(alpha(out, 2), 255) },
	"image.autoGamma": { verify: (out) => assert.ok(rgb(out, 0)[1]! > bands[0]![1]!) },
	"image.autoLevel": {
		verify: (out) => assert.deepEqual([red(out, 0), red(out, 6), alpha(out, 1)], [0, 255, 64]),
	},
	"image.autoThreshold": { verify: bw },
	"image.blackThreshold": { verify: (out) => assert.deepEqual([red(out, 0), red(out, 6)], [0, 235]) },
	"image.blueShift": { verify: (out) => assert.ok(rgb(out, 5)[2]! > bands[5]![2]!) },
	"image.brightnessContrast": { verify: (out) => assert.ok(red(out, 3) > 160) },
	"image.colorAlpha": {
		verify: (out) => {
			assert.deepEqual(pixel(out, 2), [255, 255, 255, 255]);
			assert.deepEqual(pixel(out, 0), bands[0]);
			assert.ok(red(out, 1) > 200 && red(out, 1) < 210 && alpha(out, 1) === 255);
		},
	},
	"image.contrast": { verify: (out) => assert.ok(red(out, 0) < 16 && red(out, 6) > 235) },
	"image.contrastStretch": { verify: (out) => assert.deepEqual([red(out, 0), red(out, 6)], [0, 255]) },
	"image.cycleColormap": {
		prepare: (frame) => run("image.quantize", frame, { colors: 8 }),
		verify: (out, original) => {
			assert.deepEqual(range(out), range(original));
			assert.notDeepEqual(pixel(out, 0), pixel(original, 0));
		},
	},
	"image.equalize": { verify: (out) => assert.ok(red(out, 0) > 20 && red(out, 6) === 255) },
	"image.gammaCorrect": { verify: (out) => assert.ok(red(out, 0) > 60 && red(out, 3) > 180) },
	"image.grayscale": { verify: (out) => assert.deepEqual(rgb(out, 4), [111, 111, 111]) },
	"image.inverseContrast": { verify: (out) => assert.ok(red(out, 0) > 16 && red(out, 6) < 235) },
	"image.inverseLevel": { verify: (out) => assert.ok(red(out, 0) > 30 && red(out, 6) < 225) },
	"image.inverseLevelColors": { verify: (out) => assert.ok(red(out, 0) > 40 && rgb(out, 0)[1]! < red(out, 0)) },
	"image.inverseOpaque": {
		args: { target: "#101010", fill: "#275daa" },
		verify: (out) => {
			assert.deepEqual(pixel(out, 0), bands[0]);
			assert.deepEqual(pixel(out, 6), [39, 93, 170, 255]);
		},
	},
	"image.inverseSigmoidalContrast": { verify: (out) => assert.ok(red(out, 0) > 25 && red(out, 6) < 225) },
	"image.inverseTransparent": {
		args: { color: "#101010" },
		verify: (out) => assert.deepEqual([alpha(out, 0), alpha(out, 6)], [255, 0]),
	},
	"image.level": { verify: (out) => assert.deepEqual([red(out, 0), red(out, 6)], [0, 255]) },
	"image.levelColors": { verify: (out) => assert.ok(red(out, 4) > 200 && rgb(out, 4)[2] === 0) },
	"image.linearStretch": {
		args: { blackClip: 20, whiteClip: 20 },
		verify: (out) => assert.deepEqual([red(out, 0), red(out, 1), red(out, 6), red(out, 7)], [0, 0, 255, 255]),
	},
	"image.modulate": { verify: (out) => assert.ok(red(out, 4) < 198 && rgb(out, 4)[2]! > 42) },
	"image.negate": { verify: (out) => assert.deepEqual(pixel(out, 4), [57, 163, 213, 255]) },
	"image.negateGrayScale": {
		verify: (out) => {
			assert.deepEqual(pixel(out, 0), [239, 239, 239, 255]);
			assert.deepEqual(pixel(out, 4), bands[4]);
		},
	},
	"image.normalize": { verify: (out) => assert.deepEqual([red(out, 0), red(out, 6)], [0, 255]) },
	"image.opaque": {
		args: { target: "#101010", fill: "#275daa" },
		verify: (out) => {
			assert.deepEqual(pixel(out, 0), [39, 93, 170, 255]);
			assert.deepEqual(pixel(out, 6), bands[6]);
		},
	},
	"image.posterize": {
		prepare: (frame) => frame.alpha(AlphaAction.Off),
		verify: (out) => assert.deepEqual(range(out), [0, 85, 170, 255]),
	},
	"image.quantize": { args: { colors: 4 }, verify: (out) => assert.equal(colors(out), 4) },
	"image.rangeThreshold": { verify: (out) => assert.deepEqual([red(out, 0), red(out, 3), red(out, 6)], [0, 255, 0]) },
	"image.segment": {
		verify: (out) => {
			assert.equal(colors(out), 1);
			assert.ok(red(out, 3) > 80 && red(out, 3) < 140);
		},
	},
	"image.sepiaTone": {
		verify: (out) => {
			const [r, g, b] = rgb(out, 3);
			assert.ok(r! > g! && g! > b!);
		},
	},
	"image.sigmoidalContrast": { verify: (out) => assert.ok(red(out, 0) < 10 && red(out, 6) > 240) },
	"image.solarize": { verify: (out) => assert.deepEqual([red(out, 0), red(out, 6)], [16, 20]) },
	"image.threshold": { verify: bw },
	"image.tint": {
		verify: (out) => {
			const [r, g, b] = rgb(out, 3);
			assert.ok(r! > g! && g! > b!);
		},
	},
	"image.transparent": {
		args: { color: "#101010" },
		verify: (out) => assert.deepEqual([alpha(out, 0), alpha(out, 6)], [0, 255]),
	},
	"image.whiteThreshold": { verify: (out) => assert.deepEqual([red(out, 0), red(out, 6)], [16, 255]) },
};

it("declares exactly the colour adapters covered by real-WASM tests", () => {
	const ids = Object.keys(checks).sort();
	assert.deepEqual(colourSpecs.map(({ id }) => id).sort(), ids);
	assert.deepEqual(Object.keys(colourHandlers).sort(), ids);
});
for (const spec of colourSpecs) {
	it(`${spec.id} changes image colour in pinned WASM`, () => {
		ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
			const test = checks[spec.id]!;
			test.prepare?.(frame);
			const original = bytes(frame);
			run(spec.id, frame, test.args);
			test.verify(bytes(frame), original);
		});
	});
}

it("checks the additional pinned alpha and histogram choices", () => {
	for (const action of ["On", "Off", "Extract"]) {
		ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
			if (action === "On") frame.alpha(AlphaAction.Off);
			run("image.alpha", frame, { action });
			if (action === "Extract") assert.deepEqual(rgb(bytes(frame), 1), [64, 64, 64]);
			else assert.equal(frame.hasAlpha, action === "On");
		});
	}
	for (const method of ["Kapur", "Triangle"]) {
		ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
			run("image.autoThreshold", frame, { method });
			bw(bytes(frame));
		});
	}
	ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
		run("image.grayscale", frame, { method: "Rec601Luma" });
		const [r, g, b] = rgb(bytes(frame), 4);
		assert.ok(r === g && r === b && r! > 111);
	});
});

it("restores the original background after flattening and reverses a palette cycle", () => {
	ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
		frame.backgroundColor = new MagickColor("#010203");
		const previous = frame.backgroundColor.toString();
		run("image.colorAlpha", frame);
		assert.equal(frame.backgroundColor.toString(), previous);
		assert.deepEqual(pixel(bytes(frame), 2), [255, 255, 255, 255]);
		run("image.quantize", frame, { colors: 8 });
		const original = bytes(frame);
		run("image.cycleColormap", frame, { amount: 1 });
		assert.notDeepEqual(bytes(frame), original);
		run("image.cycleColormap", frame, { amount: -1 });
		assert.deepEqual(bytes(frame), original);
	});
});

it("rejects unexpected arguments, non-hex colours and invalid ordering or palette state", () => {
	ImageMagick.read(fixture, MagickFormat.Png, (frame) => {
		assert.throws(() => run("image.alpha", frame, { action: "Remove" }), /Invalid image primitive field/);
		assert.throws(() => run("image.autoThreshold", frame, { method: "Otsu" }), /Invalid image primitive field/);
		assert.throws(() => run("image.quantize", frame, { colors: 8, colorSpace: "Lab" }), /Unexpected field/);
		assert.throws(() => run("image.tint", frame, { color: "red", strength: 10 }), /Invalid image primitive field/);
		assert.throws(() => run("image.level", frame, { blackPoint: 80, whitePoint: 20, gamma: 1 }), /Black point/);
		assert.throws(
			() => run("image.rangeThreshold", frame, { lowBlack: 25, lowWhite: 10, highWhite: 50, highBlack: 75 }),
			/ascending/,
		);
		assert.throws(() => run("image.cycleColormap", frame, { amount: 1 }), /indexed image/);
	});
});
