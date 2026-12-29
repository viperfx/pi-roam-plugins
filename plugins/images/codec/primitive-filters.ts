import {
	AlphaAction,
	Channels,
	type IMagickImage,
	NoiseType,
	Percentage,
	PixelInterpolateMethod,
} from "@imagemagick/magick-wasm";
import type { Args } from "../magick/spec.ts";
import { n, type PrimitiveContext, type PrimitiveHandler, type PrimitiveHandlers, s } from "./primitives-api.ts";

const noiseTypes = { Uniform: NoiseType.Uniform, Gaussian: NoiseType.Gaussian, Impulse: NoiseType.Impulse };
const pct = (args: Args, field: string) => new Percentage(n(args, field));
const kernel = (args: Args): [number, number] => [n(args, "radius"), n(args, "sigma")];
const side = (args: Args) => 2 * n(args, "radius") + 1;
const square = (args: Args) => side(args) ** 2;
const windowArea = (args: Args) => n(args, "width") * n(args, "height");

// A conservative per-operation estimate of pixel passes / neighbourhood visits, in addition to
// the shared aggregate and WASM/child time limits. It is not a prediction of runtime or memory.
const MAX_FILTER_WORK = 24_000_000;
type FilterWork = (args: Args, width: number, height: number) => number;
function preflight(width: number, height: number, passes: number): void {
	if (width * height * passes > MAX_FILTER_WORK) throw Error("Image filter exceeds its work budget");
}
function filter(
	passes: number | FilterWork,
	edit: (frame: IMagickImage, args: Args, checkExtent: PrimitiveContext["checkExtent"]) => void,
): PrimitiveHandler {
	return ({ image, checkExtent }, args) => {
		const frame = image();
		const { width, height } = frame;
		checkExtent(width, height, 1);
		preflight(width, height, typeof passes === "number" ? passes : passes(args, width, height));
		edit(frame, args, checkExtent);
		return null;
	};
}
function requireOpaque(frame: IMagickImage): void {
	// These native filters include alpha in edge detection. On a frame with constant
	// alpha the result can be unchanged or invisible, even though its RGB changed.
	if (!frame.hasAlpha) return;
	if (!frame.isOpaque) throw Error("This filter requires an opaque frame; flatten transparency first");
	frame.alpha(AlphaAction.Off);
}
function oddSize(args: Args): number {
	const size = n(args, "size");
	if (size % 2 !== 1) throw Error("Filter window size must be odd");
	return size;
}

export const filtersHandlers: PrimitiveHandlers = {
	"image.adaptiveBlur": filter(
		(args) => 4 * square(args),
		(frame, args) => {
			requireOpaque(frame);
			frame.adaptiveBlur(...kernel(args));
		},
	),
	"image.adaptiveSharpen": filter(
		(args) => 4 * square(args),
		(frame, args) => {
			requireOpaque(frame);
			frame.adaptiveSharpen(...kernel(args));
		},
	),
	"image.adaptiveThreshold": filter(windowArea, (frame, args) =>
		frame.adaptiveThreshold(n(args, "width"), n(args, "height"), pct(args, "bias"), Channels.RGB),
	),
	"image.addNoise": filter(8, (frame, args) => {
		// Use the three-argument overload: with two numbers the binding treats the second as channels.
		frame.addNoise(noiseTypes[s(args, "type") as keyof typeof noiseTypes], n(args, "attenuate"), Channels.RGB);
	}),
	"image.bilateralBlur": filter(
		(args) => 3 * windowArea(args),
		(frame, args) =>
			frame.bilateralBlur(n(args, "width"), n(args, "height"), n(args, "intensitySigma"), n(args, "spatialSigma")),
	),
	"image.blur": filter(
		(args) => 2 * side(args),
		(frame, args) => frame.blur(...kernel(args)),
	),
	"image.cannyEdge": filter(
		(args) => 2 * side(args) + 32,
		(frame, args) => {
			if (n(args, "lower") >= n(args, "upper"))
				throw Error("Lower Canny threshold must be less than upper threshold");
			frame.cannyEdge(...kernel(args), pct(args, "lower"), pct(args, "upper"));
		},
	),
	"image.charcoal": filter(
		(args) => 3 * square(args) + 8,
		(frame, args) => frame.charcoal(...kernel(args)),
	),
	"image.clahe": filter(8, (frame, args, checkExtent) => {
		const tw = n(args, "tileWidth"),
			th = n(args, "tileHeight");
		if (tw > frame.width || th > frame.height) throw Error("CLAHE tiles cannot exceed the frame extent");
		const paddedWidth = Math.ceil(frame.width / tw) * tw;
		const paddedHeight = Math.ceil(frame.height / th) * th;
		checkExtent(paddedWidth, paddedHeight, 1);
		preflight(paddedWidth, paddedHeight, 8);
		frame.clahe(tw, th, n(args, "bins"), n(args, "clipLimit"));
	}),
	"image.despeckle": filter(64, (frame) => frame.despeckle()),
	"image.edge": filter(square, (frame, args) => {
		requireOpaque(frame);
		frame.edge(n(args, "radius"));
	}),
	"image.emboss": filter(
		(args) => square(args) + 8,
		(frame, args) => frame.emboss(...kernel(args)),
	),
	"image.gaussianBlur": filter(square, (frame, args) => frame.gaussianBlur(...kernel(args))),
	"image.kuwahara": filter(
		(args) => 5 * square(args),
		(frame, args) => frame.kuwahara(...kernel(args)),
	),
	"image.meanShift": filter(
		(args) => 100 * windowArea(args),
		(frame, args) => frame.meanShift(n(args, "width"), n(args, "height"), pct(args, "colorDistance")),
	),
	"image.medianFilter": filter(
		(args) => 8 * n(args, "size") ** 2,
		(frame, args) => frame.medianFilter(oddSize(args)),
	),
	"image.motionBlur": filter(
		(args) => 2 * side(args),
		(frame, args) => frame.motionBlur(...kernel(args), n(args, "angle")),
	),
	"image.oilPaint": filter(
		(args) => 256 + square(args),
		(frame, args) => frame.oilPaint(n(args, "radius")),
	),
	"image.reduceNoise": filter(
		(args) => 8 * n(args, "size") ** 2,
		(frame, args) => frame.reduceNoise(oddSize(args)),
	),
	"image.rotationalBlur": filter(
		// The native operation chooses angle samples from angle times distance to a corner.
		(args, w, h) => 4 + Math.ceil((Math.hypot(w, h) * Math.abs(n(args, "angle")) * Math.PI) / 180),
		(frame, args) => frame.rotationalBlur(n(args, "angle")),
	),
	"image.selectiveBlur": filter(
		(args) => 2 * square(args),
		(frame, args) => frame.selectiveBlur(...kernel(args), pct(args, "threshold")),
	),
	"image.shade": filter(12, (frame, args) => frame.shade(n(args, "azimuth"), n(args, "elevation"))),
	"image.shadeGrayscale": filter(12, (frame, args) => frame.shadeGrayscale(n(args, "azimuth"), n(args, "elevation"))),
	"image.sharpen": filter(square, (frame, args) => frame.sharpen(...kernel(args))),
	"image.sketch": filter(
		(args) => 4 * (square(args) + 64),
		(frame, args, checkExtent) => {
			// SketchImage makes a double-size intermediate for its noise and edge layers.
			checkExtent(2 * frame.width, 2 * frame.height, 1);
			frame.sketch(...kernel(args), n(args, "angle"));
		},
	),
	"image.spread": filter(10, (frame, args) => frame.spread(PixelInterpolateMethod.Nearest, n(args, "radius"))),
	"image.unsharpMask": filter(
		(args) => 2 * side(args) + 4,
		(frame, args) => frame.unsharpMask(...kernel(args), n(args, "amount"), n(args, "threshold")),
	),
	"image.vignette": filter(
		(args) => 2 * side(args) + 8,
		(frame, args) => {
			const x = n(args, "x"),
				y = n(args, "y");
			if (2 * x >= frame.width || 2 * y >= frame.height) throw Error("Vignette insets must leave a non-empty oval");
			frame.vignette(...kernel(args), x, y);
		},
	),
	"image.waveletDenoise": filter(24, (frame, args) =>
		frame.waveletDenoise(pct(args, "threshold"), n(args, "softness")),
	),
};
