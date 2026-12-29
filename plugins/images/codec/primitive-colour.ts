import {
	AlphaAction,
	AutoThresholdMethod,
	Channels,
	ClassType,
	ColorSpace,
	DitherMethod,
	type IMagickImage,
	MagickColor,
	MagickGeometry,
	Percentage,
	PixelIntensityMethod,
	QuantizeSettings,
	Quantum,
} from "@imagemagick/magick-wasm";
import type { Args } from "../magick/spec.ts";
import { n, type PrimitiveHandler, type PrimitiveHandlers, s } from "./primitives-api.ts";

const alphaActions = {
	On: AlphaAction.On,
	Off: AlphaAction.Off,
	Opaque: AlphaAction.Opaque,
	Extract: AlphaAction.Extract,
};
const thresholdMethods = {
	Kapur: AutoThresholdMethod.Kapur,
	OTSU: AutoThresholdMethod.OTSU,
	Triangle: AutoThresholdMethod.Triangle,
};
const grayscaleMethods = { Rec601Luma: PixelIntensityMethod.Rec601Luma, Rec709Luma: PixelIntensityMethod.Rec709Luma };
const pct = (args: Args, field: string) => new Percentage(n(args, field));
const hex = (args: Args, field: string) => new MagickColor(s(args, field));

function colour(edit: (frame: IMagickImage, args: Args) => void, maxPixels?: number): PrimitiveHandler {
	return ({ image, checkExtent }, args) => {
		const frame = image();
		checkExtent(frame.width, frame.height, 1);
		if (maxPixels !== undefined && frame.width * frame.height > maxPixels)
			throw Error(`Image colour operation exceeds its ${maxPixels} pixel budget`);
		edit(frame, args);
		return null;
	};
}

function levelPoints(args: Args): [Percentage, Percentage, number] {
	if (n(args, "blackPoint") >= n(args, "whitePoint")) throw Error("Black point must be less than white point");
	return [pct(args, "blackPoint"), pct(args, "whitePoint"), n(args, "gamma")];
}

export const colourHandlers: PrimitiveHandlers = {
	"image.alpha": colour((frame, args) => frame.alpha(alphaActions[s(args, "action") as keyof typeof alphaActions])),
	"image.autoGamma": colour((frame) => frame.autoGamma()),
	"image.autoLevel": colour((frame) => frame.autoLevel(Channels.RGB)),
	"image.autoThreshold": colour((frame, args) =>
		frame.autoThreshold(thresholdMethods[s(args, "method") as keyof typeof thresholdMethods]),
	),
	"image.blackThreshold": colour((frame, args) => frame.blackThreshold(pct(args, "threshold"))),
	"image.blueShift": colour((frame, args) => frame.blueShift(n(args, "factor"))),
	"image.brightnessContrast": colour((frame, args) =>
		frame.brightnessContrast(pct(args, "brightness"), pct(args, "contrast")),
	),
	"image.colorAlpha": colour((frame, args) => {
		if (!frame.hasAlpha) return;
		// The binding's colorAlpha reads a synthetic image via a coder and directly swaps its native pointer.
		// Remove alpha against a temporary background instead, keeping the checked frame and its metadata.
		const previous = frame.backgroundColor;
		try {
			frame.backgroundColor = hex(args, "color");
			frame.alpha(AlphaAction.Remove);
		} finally {
			frame.backgroundColor = previous;
		}
	}),
	"image.contrast": colour((frame) => frame.contrast()),
	"image.contrastStretch": colour((frame, args) =>
		frame.contrastStretch(pct(args, "blackClip"), pct(args, "whiteClip")),
	),
	"image.cycleColormap": colour((frame, args) => {
		if (frame.classType !== ClassType.Pseudo || frame.colormapSize < 2)
			throw Error("Cycling requires an indexed image with at least two palette entries");
		frame.cycleColormap(n(args, "amount"));
	}),
	"image.equalize": colour((frame) => frame.equalize()),
	"image.gammaCorrect": colour((frame, args) => frame.gammaCorrect(n(args, "gamma"))),
	"image.grayscale": colour((frame, args) =>
		frame.grayscale(grayscaleMethods[s(args, "method") as keyof typeof grayscaleMethods]),
	),
	"image.inverseContrast": colour((frame) => frame.inverseContrast()),
	"image.inverseLevel": colour((frame, args) => frame.inverseLevel(...levelPoints(args))),
	"image.inverseLevelColors": colour((frame, args) =>
		frame.inverseLevelColors(hex(args, "blackColor"), hex(args, "whiteColor")),
	),
	"image.inverseOpaque": colour((frame, args) => frame.inverseOpaque(hex(args, "target"), hex(args, "fill"))),
	"image.inverseSigmoidalContrast": colour((frame, args) =>
		frame.inverseSigmoidalContrast(n(args, "contrast"), pct(args, "midpoint")),
	),
	"image.inverseTransparent": colour((frame, args) => frame.inverseTransparent(hex(args, "color"))),
	"image.level": colour((frame, args) => frame.level(...levelPoints(args))),
	"image.levelColors": colour((frame, args) => frame.levelColors(hex(args, "blackColor"), hex(args, "whiteColor"))),
	"image.linearStretch": colour((frame, args) => {
		// LinearStretchImage takes pixel counts; this binding converts Percentage against Quantum.max.
		const factor = (frame.width * frame.height) / Quantum.max;
		frame.linearStretch(new Percentage(n(args, "blackClip") * factor), new Percentage(n(args, "whiteClip") * factor));
	}),
	"image.modulate": colour((frame, args) =>
		frame.modulate(pct(args, "brightness"), pct(args, "saturation"), pct(args, "hue")),
	),
	"image.negate": colour((frame) => frame.negate(Channels.RGB)),
	"image.negateGrayScale": colour((frame) => frame.negateGrayScale(Channels.RGB)),
	"image.normalize": colour((frame) => frame.normalize()),
	"image.opaque": colour((frame, args) => frame.opaque(hex(args, "target"), hex(args, "fill"))),
	"image.posterize": colour((frame, args) => frame.posterize(n(args, "levels"), DitherMethod.No), 2_000_000),
	"image.quantize": colour((frame, args) => {
		const settings = new QuantizeSettings();
		settings.colors = n(args, "colors");
		settings.colorSpace = ColorSpace.sRGB;
		settings.ditherMethod = DitherMethod.No;
		settings.measureErrors = false;
		frame.quantize(settings);
	}, 2_000_000),
	"image.rangeThreshold": colour((frame, args) => {
		const lowBlack = n(args, "lowBlack"),
			lowWhite = n(args, "lowWhite"),
			highWhite = n(args, "highWhite"),
			highBlack = n(args, "highBlack");
		if (lowBlack > lowWhite || lowWhite > highWhite || highWhite > highBlack)
			throw Error("Range thresholds must be in ascending order");
		frame.rangeThreshold(
			new Percentage(lowBlack),
			new Percentage(lowWhite),
			new Percentage(highWhite),
			new Percentage(highBlack),
		);
	}),
	"image.segment": colour(
		(frame, args) => frame.segment(ColorSpace.sRGB, n(args, "clusterThreshold"), n(args, "smoothingThreshold")),
		1_000_000,
	),
	"image.sepiaTone": colour((frame, args) => frame.sepiaTone(pct(args, "threshold"))),
	"image.sigmoidalContrast": colour((frame, args) =>
		frame.sigmoidalContrast(n(args, "contrast"), pct(args, "midpoint")),
	),
	"image.solarize": colour((frame, args) => frame.solarize(pct(args, "threshold"))),
	"image.threshold": colour((frame, args) => frame.threshold(pct(args, "threshold"))),
	"image.tint": colour((frame, args) => {
		// Native takes a geometry-shaped string, not an image size. Only a bounded number is formatted here.
		frame.tint(new MagickGeometry(`${n(args, "strength").toFixed(2)}%`), hex(args, "color"));
	}),
	"image.transparent": colour((frame, args) => frame.transparent(hex(args, "color"))),
	"image.whiteThreshold": colour((frame, args) => frame.whiteThreshold(pct(args, "threshold"))),
};
