import assert from "node:assert/strict";
import { before, it } from "node:test";
import {
	type IMagickImage,
	MagickColor,
	MagickFormat,
	MagickGeometry,
	MagickImage,
	MagickImageCollection,
} from "@imagemagick/magick-wasm";
import { PNG } from "pngjs";
import { MAX_EDGE, MAX_FRAMES, MAX_PIXELS } from "../../codec/limits.ts";
import { initialiseMagick } from "../../codec/magick-runtime.ts";
import { collectionHandlers } from "../../codec/primitive-collection.ts";
import type { PrimitiveContext } from "../../codec/primitives-api.ts";
import { collectionPending, collectionSpecs } from "../../magick/collection.ts";
import { type Args, type PrimitiveId, validate } from "../../magick/spec.ts";

before(() => initialiseMagick());

type Rgba = readonly [number, number, number, number];
const red = [255, 0, 0, 255] as const;
const green = [0, 255, 0, 255] as const;
const blue = [0, 0, 255, 255] as const;
const clear = [0, 0, 0, 0] as const;
const gray = (shade: number): Rgba => [shade, shade, shade, 255];

function image(width: number, height: number, color: Rgba | ((x: number, y: number) => Rgba)) {
	const png = new PNG({ width, height });
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++)
			png.data.set(typeof color === "function" ? color(x, y) : color, (y * width + x) * 4);
	}
	return MagickImage.create(PNG.sync.write(png));
}
function pixel(image: IMagickImage, x = 0, y = 0): Rgba {
	return image.getPixels((pixels) => {
		const color = pixels.getColor(x, y);
		assert.ok(color);
		return [color.r, color.g, color.b, color.a];
	});
}
const extent = (image: IMagickImage) => [image.width, image.height];
function pageOf(image: IMagickImage) {
	const { x, y, width, height } = image.page;
	return [x, y, width, height];
}
const idFor = (method: string): PrimitiveId => `collection.${method}`;
function descriptor(method: string) {
	const spec = collectionSpecs.find((entry) => entry.id === idFor(method));
	assert.ok(spec);
	return spec;
}

// Like the child runner, copy callback-owned images synchronously and commit the
// new frame list only after the handler has returned. Dispose both lists on failure.
function withCollection(
	frames: IMagickImage[],
	check: (run: (method: string, args?: Args) => IMagickImage[], ctx: PrimitiveContext) => void,
	palette?: IMagickImage,
) {
	let active = MagickImageCollection.create();
	active.push(...frames);
	let pending: typeof active | undefined;
	function setReplacement(result: Iterable<IMagickImage>) {
		assert.equal(pending, undefined);
		pending = MagickImageCollection.create();
		for (const original of result) {
			const copy = MagickImage.create(
				original.write(MagickFormat.Png, (bytes): Uint8Array => new Uint8Array(bytes)),
			);
			pending.push(copy);
			copy.page = original.page;
			copy.animationDelay = original.animationDelay;
			copy.animationIterations = original.animationIterations;
			copy.animationTicksPerSecond = original.animationTicksPerSecond;
			copy.gifDisposeMethod = original.gifDisposeMethod;
		}
	}
	const ctx: PrimitiveContext = {
		image: () => active[0]!,
		collection: () => active,
		source: (id) => {
			assert.equal(id, "palette");
			assert.ok(palette);
			return palette;
		},
		font: () => assert.fail("unexpected collection font lookup"),
		replaceImage: (result) => setReplacement([result]),
		replaceCollection: setReplacement,
		checkExtent: (w, h, count = 1) => {
			if (
				![w, h, count].every((v) => Number.isSafeInteger(v) && v > 0) ||
				w > MAX_EDGE ||
				h > MAX_EDGE ||
				count > MAX_FRAMES ||
				w * h * count > MAX_PIXELS
			)
				throw Error(`fixture extent budget: ${w}x${h}x${count}`);
		},
	};
	try {
		check((method, args = {}) => {
			const spec = descriptor(method);
			validate(spec.args, args);
			const handler = collectionHandlers[spec.id];
			assert.ok(handler);
			const result = handler(ctx, args);
			validate(spec.result, result);
			if (pending) {
				assert.match(spec.effect, /^replace/);
				active.dispose();
				active = pending;
				pending = undefined;
			} else assert.equal(spec.effect, "mutate");
			return Array.from(active);
		}, ctx);
	} finally {
		pending?.dispose();
		active.dispose();
		palette?.dispose();
	}
}

type TestVariant = { method: string; args?: Args };
const append: Array<TestVariant & { size: [number, number]; sample: [number, number] }> = [
	{ method: "appendHorizontally", size: [5, 2], sample: [3, 0] },
	{ method: "appendVertically", size: [3, 4], sample: [0, 2] },
];
for (const { method, size, sample } of append) {
	it(`collection.${method} joins all frames and replaces the list with one image`, () => {
		withCollection([image(3, 2, red), image(2, 2, blue)], (run) => {
			const result = run(method);
			assert.equal(result.length, 1);
			assert.deepEqual(extent(result[0]!), size);
			assert.deepEqual(pixel(result[0]!), red);
			assert.deepEqual(pixel(result[0]!, ...sample), blue);
		});
	});
}

it("collection.clone retains each frame and its animation controls after the native callback expires", () => {
	const first = image(3, 2, red);
	const last = image(1, 1, blue);
	first.animationIterations = 2;
	last.animationDelay = 14;
	last.page = new MagickGeometry(2, 1, 3, 2);
	withCollection([first, last], (run) => {
		const result = run("clone");
		assert.equal(result.length, 2);
		assert.notEqual(result[0], first);
		assert.notEqual(result[1], last);
		assert.deepEqual(
			result.map((frame) => pixel(frame)),
			[red, blue],
		);
		assert.deepEqual(pageOf(result[1]!), [2, 1, 3, 2]);
		assert.equal(result[0]!.animationIterations, 2);
		assert.equal(result[1]!.animationDelay, 14);
	});
});

it("collection.coalesce rebuilds a delta frame at its offset on the shared canvas", () => {
	const first = image(5, 3, red);
	const delta = image(1, 1, blue);
	delta.page = new MagickGeometry(2, 1, 5, 3);
	delta.animationDelay = 7;
	withCollection([first, delta], (run) => {
		const result = run("coalesce");
		assert.deepEqual(result.map(extent), [
			[5, 3],
			[5, 3],
		]);
		assert.deepEqual(pixel(result[0]!, 2, 1), red);
		assert.deepEqual(pixel(result[1]!, 0, 0), red);
		assert.deepEqual(pixel(result[1]!, 2, 1), blue);
		assert.equal(result[1]!.animationDelay, 7);
	});
});

it("collection.combine uses three intensity frames for distinct RGB components", () => {
	withCollection([image(2, 2, gray(23)), image(2, 2, gray(101)), image(2, 2, gray(187))], (run) => {
		const result = run("combine");
		assert.equal(result.length, 1);
		assert.deepEqual(extent(result[0]!), [2, 2]);
		assert.deepEqual(pixel(result[0]!, 1, 1), [23, 101, 187, 255]);
	});
});

for (const method of ["deconstruct", "optimize", "optimizePlus"]) {
	it(`collection.${method} keeps the changed pixels and the offset of a tight delta`, () => {
		const base = image(5, 3, red);
		const changed = image(5, 3, (x, y) => (x === 2 && y === 1 ? blue : red));
		base.animationDelay = 2;
		changed.animationDelay = 3;
		const inputs = [base, changed];
		if (method === "optimizePlus") {
			const duplicate = image(5, 3, (x, y) => (x === 2 && y === 1 ? blue : red));
			duplicate.animationDelay = 4;
			inputs.push(duplicate);
		}
		withCollection(inputs, (run) => {
			const result = run(method);
			assert.deepEqual(result.map(extent), [
				[5, 3],
				[1, 1],
			]);
			assert.deepEqual(pageOf(result[1]!), [2, 1, 5, 3]);
			assert.deepEqual(pixel(result[1]!), blue);
			assert.equal(result[1]!.animationDelay, method === "optimizePlus" ? 7 : 3);
		});
	});
}

for (const [operator, expected] of [
	["min", 24],
	["max", 80],
	["mean", 52],
	["sum", 104],
] as const) {
	it(`collection.evaluate ${operator} combines corresponding pixels`, () => {
		withCollection([image(3, 1, gray(24)), image(3, 1, gray(80))], (run) => {
			const result = run("evaluate", { operator });
			assert.equal(result.length, 1);
			assert.deepEqual(pixel(result[0]!, 2, 0), gray(expected));
		});
	});
}

for (const [template, expected] of [
	["average", [128, 0, 128, 255]],
	["absoluteDifference", [255, 0, 255, 255]],
] as const) {
	it(`collection.fx ${template} applies only its built-in RGB template`, () => {
		withCollection([image(1, 2, red), image(1, 2, blue)], (run) => {
			const result = run("fx", { template });
			assert.equal(result.length, 1);
			assert.deepEqual(pixel(result[0]!, 0, 1), expected);
		});
	});
}

for (const method of ["flatten", "merge", "mosaic"]) {
	it(`collection.${method} uses its distinct canvas rule for positive and negative offsets`, () => {
		const origin = image(2, 2, red);
		const right = image(1, 1, blue);
		const left = image(1, 1, green);
		right.page = new MagickGeometry(3, 1, 1, 1);
		left.page = new MagickGeometry(-1, 0, 1, 1);
		withCollection([origin, right, left], (run) => {
			const result = run(method);
			assert.equal(result.length, 1);
			const output = result[0]!;
			if (method === "flatten") {
				assert.deepEqual(extent(output), [2, 2]);
				assert.deepEqual(pixel(output, 0, 0), red);
			} else if (method === "mosaic") {
				assert.deepEqual(extent(output), [4, 2]);
				assert.deepEqual(pixel(output, 0, 0), red);
				assert.deepEqual(pixel(output, 3, 1), blue);
			} else {
				assert.deepEqual(extent(output), [5, 2]);
				assert.deepEqual(pixel(output, 0, 0), green);
				assert.deepEqual(pixel(output, 1, 0), red);
				assert.deepEqual(pixel(output, 4, 1), blue);
			}
		});
	});
}

it("collection.montage packs mixed sizes into a predictable single page with a gap and an empty cell", () => {
	withCollection([image(3, 2, red), image(1, 1, blue), image(1, 2, green)], (run) => {
		const result = run("montage", { columns: 2, gap: 1, background: "#444444" });
		assert.equal(result.length, 1);
		const sheet = result[0]!;
		assert.deepEqual(extent(sheet), [7, 5]);
		assert.deepEqual(pixel(sheet, 0, 0), red);
		assert.deepEqual(pixel(sheet, 5, 0), blue);
		assert.deepEqual(pixel(sheet, 1, 3), green);
		assert.deepEqual(pixel(sheet, 3, 0), gray(68));
		assert.deepEqual(pixel(sheet, 5, 4), gray(68));
	});
});

it("collection.morph inserts the predicted frames and retains both endpoints in encoded GIF output", () => {
	const a = image(3, 2, red);
	const b = image(3, 2, blue);
	a.animationDelay = 8;
	b.animationDelay = 8;
	withCollection([a, b], (run, ctx) => {
		const result = run("morph", { between: 2 });
		assert.deepEqual(
			result.map(extent),
			Array.from({ length: 4 }, () => [3, 2]),
		);
		const expected = [red, [170, 0, 85, 255], [85, 0, 170, 255], blue];
		assert.deepEqual(
			result.map((frame) => pixel(frame)),
			expected,
		);
		ctx.collection().write(MagickFormat.Gif, (bytes) => {
			const decoded = MagickImageCollection.create(bytes);
			try {
				assert.deepEqual(
					Array.from(decoded, (frame) => pixel(frame)),
					expected,
				);
			} finally {
				decoded.dispose();
			}
		});
	});
});

it("collection.optimizeTransparency masks unchanged pixels across frames but preserves changed pixels", () => {
	withCollection([image(5, 3, red), image(5, 3, (x, y) => (x === 2 && y === 1 ? blue : red))], (run) => {
		const result = run("optimizeTransparency");
		assert.deepEqual(result.map(extent), [
			[5, 3],
			[5, 3],
		]);
		assert.deepEqual(pixel(result[0]!), red);
		assert.equal(pixel(result[1]!)[3], 0);
		assert.deepEqual(pixel(result[1]!, 2, 1), blue);
	});
});

it("collection.polynomial applies one coefficient and exponent per frame", () => {
	withCollection([image(2, 2, [128, 0, 0, 255]), image(2, 2, blue)], (run) => {
		const result = run("polynomial", {
			terms: [
				{ coefficient: 0.75, exponent: 2 },
				{ coefficient: 0.25, exponent: 1 },
			],
		});
		assert.equal(result.length, 1);
		assert.deepEqual(pixel(result[0]!), [48, 0, 64, 255]);
	});
});

it("collection.quantize reduces differing input colors to a shared palette", () => {
	withCollection([image(5, 1, (x) => [x * 50, 0, 0, 255]), image(5, 1, (x) => [0, 0, x * 50, 255])], (run) => {
		const result = run("quantize", { colors: 2, dither: "floydSteinberg" });
		assert.equal(result.length, 2);
		const colors = new Set(result.flatMap((frame) => Array.from({ length: 5 }, (_, x) => pixel(frame, x).join(","))));
		assert.equal(colors.size, 2);
	});
});

it("collection.remap takes colors from one declared palette without changing its source", () => {
	const palette = image(2, 1, (x) => (x ? blue : red));
	withCollection(
		[image(3, 2, [201, 0, 50, 255]), image(3, 1, [5, 0, 221, 255])],
		(run) => {
			const result = run("remap", { palette: "palette" });
			assert.deepEqual(
				result.map((frame) => pixel(frame)),
				[red, blue],
			);
			assert.deepEqual([pixel(palette), pixel(palette, 1, 0)], [red, blue]);
		},
		palette,
	);
});

it("collection.trimBounds changes only the page union, and resetPage clears it on every frame", () => {
	const a = image(2, 1, red);
	const b = image(1, 2, blue);
	a.page = new MagickGeometry(-2, 1, 10, 10);
	b.page = new MagickGeometry(1, -3, 10, 10);
	withCollection([a, b], (run) => {
		const union = run("trimBounds");
		assert.deepEqual(union.map(pageOf), [
			[0, 4, 4, 5],
			[3, 0, 4, 5],
		]);
		assert.deepEqual(union.map(extent), [
			[2, 1],
			[1, 2],
		]);
		const reset = run("resetPage");
		assert.deepEqual(reset.map(pageOf), [
			[0, 0, 0, 0],
			[0, 0, 0, 0],
		]);
		assert.deepEqual(
			reset.map((frame) => pixel(frame)),
			[red, blue],
		);
	});
});

for (const vertical of [false, true]) {
	const method = vertical ? "smushVertical" : "smushHorizontal";
	it(`collection.${method} packs transparent edges before inserting spacing`, () => {
		const w = vertical ? 2 : 3;
		const h = vertical ? 3 : 2;
		const a = image(w, h, (x, y) => ((vertical ? y : x) === 0 ? red : clear));
		const b = image(w, h, (x, y) => ((vertical ? y : x) === 2 ? blue : clear));
		withCollection([a, b], (run) => {
			const result = run(method, { offset: 1 });
			assert.equal(result.length, 1);
			const output = result[0]!;
			assert.deepEqual(extent(output), vertical ? [2, 4] : [4, 2]);
			assert.deepEqual(pixel(output), red);
			assert.deepEqual(pixel(output, vertical ? 0 : 3, vertical ? 3 : 0), blue);
		});
	});
}

it("collection descriptors are closed and do not claim an unsupported complex image pair", () => {
	assert.deepEqual(Object.keys(collectionHandlers).sort(), collectionSpecs.map(({ id }) => id).sort());
	for (const spec of collectionSpecs) validate(spec.args, spec.example);
	assert.match(collectionPending["collection.complex"]!, /two-plane/);
	assert.throws(() => validate(descriptor("fx").args, { expression: "u[0]" }), /Missing|Unexpected/);
	assert.throws(() => validate(descriptor("fx").args, { template: "u[0]" }), /Invalid/);
	assert.throws(
		() => validate(descriptor("montage").args, { columns: 2, textureFileName: "paper.png" }),
		/Unexpected/,
	);
	assert.throws(() => validate(descriptor("montage").args, { columns: 2, background: "white" }), /Invalid/);
	assert.throws(() => validate(descriptor("remap").args, { palette: "../paper.png" }), /Invalid/);
	assert.throws(() => validate(descriptor("smushHorizontal").args, { offset: -1 }), /Invalid/);
});

it("collection preflights expanded frame counts and rejects incompatible operation inputs", () => {
	withCollection(
		Array.from({ length: 5 }, () => image(1, 1, red)),
		(run) => {
			assert.throws(() => run("morph", { between: 16 }), /fixture extent budget: 1x1x69/);
			assert.throws(
				() => run("polynomial", { terms: [{ coefficient: 1, exponent: 1 }] }),
				/one polynomial term per frame/,
			);
			assert.throws(() => run("combine"), /requires 3 frames/);
		},
	);
	withCollection(
		Array.from({ length: 33 }, () => image(1, 1, red)),
		(run) => {
			assert.throws(() => run("optimizePlus"), /fixture extent budget: 1x1x65/);
		},
	);
	withCollection([image(3, 2, red), image(1, 1, blue)], (run) => {
		assert.throws(() => run("optimize"), /equal-sized frames/);
		assert.throws(() => run("evaluate", { operator: "mean" }), /equal-sized frames/);
	});
	withCollection(
		[image(1, 1, red)],
		(run) => {
			assert.throws(() => run("remap", { palette: "palette" }), /palette must not exceed 256 pixels/);
		},
		image(257, 1, blue),
	);
});

it("collection checks strip, contact-sheet and animation extents before allocating", () => {
	withCollection([image(9000, 1, red), image(9000, 1, blue)], (run) => {
		assert.throws(() => run("appendHorizontally"), /fixture extent budget: 18000x1x1/);
		assert.throws(() => run("montage", { columns: 2, gap: 1 }), /fixture extent budget: 18001x1x1/);
		assert.throws(() => run("smushHorizontal", { offset: 2 }), /fixture extent budget: 18002x1x1/);
	});
	const padded = image(1, 1, red);
	padded.page = new MagickGeometry(2000, 1);
	withCollection([padded, image(10, 1, blue)], (run) => {
		// The raw output is only 11 pixels wide; the scaled page would exceed the limit.
		assert.throws(() => run("smushHorizontal", { offset: 0 }), /fixture extent budget: 22000x1x1/);
		assert.deepEqual(extent(run("appendHorizontally")[0]!), [11, 1]);
	});
	const a = image(1, 1, red);
	const b = image(1, 1, blue);
	a.page = new MagickGeometry(0, 0, 3990, 3990);
	withCollection([a, b], (run) => {
		assert.throws(() => run("coalesce"), /fixture extent budget: 3990x3990x2/);
		b.page = new MagickGeometry(-1, 0, 3, 1);
		assert.throws(() => run("coalesce"), /must fit on the animation canvas/);
	});
});

it("collection bounds the FX interpreter work even when the predicted output fits", () => {
	const a = MagickImage.create(new MagickColor("#FF0000"), 1001, 500);
	const b = MagickImage.create(new MagickColor("#0000FF"), 1001, 500);
	withCollection([a, b], (run, ctx) => {
		assert.throws(() => run("fx", { template: "average" }), /Image operation exceeds the pixel budget/);
		assert.equal(ctx.collection().length, 2);
	});
});
