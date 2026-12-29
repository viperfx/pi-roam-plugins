import {
	type Args,
	choice,
	color,
	integer,
	nil,
	number,
	object,
	type PrimitiveSpec,
	type Rule,
	string,
} from "./spec.ts";

// Keep these choices in sync with the explicit 0.0.47 mappings in primitive-colour.ts.
const percentage = number(0, 100);
const modulation = number(0, 200);
const gamma = number(0.1, 5);
const levelArgs = { blackPoint: percentage, whitePoint: percentage, gamma };
const levelColors = { blackColor: color, whiteColor: color };
const replaceColors = { target: color, fill: color };
const sigmoid = { contrast: number(0.1, 20), midpoint: percentage };
const clipping = { blackClip: number(0, 40), whiteClip: number(0, 40) };
const opaqueHex = string(7, 7, "^#[0-9a-fA-F]{6}$");

function colour(
	name: string,
	description: string,
	properties: Record<string, Rule> = {},
	example: Args = {},
	restrictions?: string,
	status: PrimitiveSpec["status"] = "direct",
): PrimitiveSpec {
	return {
		id: `image.${name}`,
		effect: "mutate",
		status,
		args: object(properties),
		result: nil,
		description,
		example,
		...(restrictions ? { restrictions } : {}),
	};
}

export const colourSpecs: readonly PrimitiveSpec[] = [
	colour(
		"alpha",
		"Change how the active frame uses its alpha channel.",
		{ action: choice("On", "Off", "Opaque", "Extract") },
		{ action: "Opaque" },
		"Only On, Off, Opaque and Extract are accepted; use colorAlpha to flatten over a solid colour.",
	),
	colour("autoGamma", "Choose gamma from the active frame's intensity distribution."),
	colour("autoLevel", "Stretch the active frame's RGB intensities to the available range."),
	colour(
		"autoThreshold",
		"Choose a histogram threshold and convert the frame to black and white.",
		{ method: choice("Kapur", "OTSU", "Triangle") },
		{ method: "OTSU" },
	),
	colour(
		"blackThreshold",
		"Set samples below the threshold percentage to black.",
		{ threshold: percentage },
		{ threshold: 25 },
	),
	colour("blueShift", "Apply a cool, moonlight-like colour shift.", { factor: number(0.1, 3) }, { factor: 1.5 }),
	colour(
		"brightnessContrast",
		"Adjust brightness and contrast as percentages, with zero unchanged.",
		{ brightness: number(-100, 100), contrast: number(-100, 100) },
		{ brightness: 12, contrast: 5 },
	),
	colour(
		"colorAlpha",
		"Composite transparency over an opaque solid colour.",
		{ color: opaqueHex },
		{ color: "#ffffff" },
		"Opaque RGB hex only. Uses native alpha removal over a temporary background; no solid-colour coder is used.",
		"adapted",
	),
	colour("contrast", "Increase contrast by one native contrast step."),
	colour("contrastStretch", "Stretch contrast after clipping the given percentages of pixels at each end.", clipping, {
		blackClip: 1,
		whiteClip: 1,
	}),
	colour(
		"cycleColormap",
		"Cycle an existing indexed palette by a signed number of entries.",
		{ amount: integer(-16, 16) },
		{ amount: 1 },
		"Requires an indexed frame with at least two palette entries.",
	),
	colour("equalize", "Redistribute intensities by equalising their histogram."),
	colour("gammaCorrect", "Apply gamma correction with the given gamma value.", { gamma }, { gamma: 2.2 }),
	colour(
		"grayscale",
		"Convert the active frame to grayscale using a fixed set of luma methods.",
		{ method: choice("Rec601Luma", "Rec709Luma") },
		{ method: "Rec709Luma" },
	),
	colour("inverseContrast", "Decrease contrast by one native contrast step."),
	colour(
		"inverseLevel",
		"Map the full intensity range into the given black and white points with gamma.",
		levelArgs,
		{ blackPoint: 12, whitePoint: 88, gamma: 1 },
		"Black point must be less than white point.",
	),
	colour("inverseLevelColors", "Map black and white toward the two given colours.", levelColors, {
		blackColor: "#301830",
		whiteColor: "#e8efef",
	}),
	colour("inverseOpaque", "Replace pixels that do not match the target with the fill colour.", replaceColors, {
		target: "#000000",
		fill: "#275daa",
	}),
	colour("inverseSigmoidalContrast", "Reduce contrast using a sigmoid with the given midpoint percentage.", sigmoid, {
		contrast: 5,
		midpoint: 50,
	}),
	colour(
		"inverseTransparent",
		"Make pixels that do not match the given colour transparent.",
		{ color },
		{ color: "#000000" },
	),
	colour(
		"level",
		"Expand the range between black and white points, then apply gamma.",
		levelArgs,
		{ blackPoint: 12, whitePoint: 88, gamma: 1 },
		"Black point must be less than white point.",
	),
	colour(
		"levelColors",
		"Stretch each colour channel using the given colours as black and white points.",
		levelColors,
		{ blackColor: "#201030", whiteColor: "#e8efef" },
	),
	colour(
		"linearStretch",
		"Linearly stretch intensities after clipping a percentage of pixels at each end.",
		clipping,
		{ blackClip: 1, whiteClip: 1 },
		"Converts pixel counts to the binding's quantum-scaled arguments.",
		"adapted",
	),
	colour(
		"modulate",
		"Adjust brightness, saturation and hue; 100 is neutral for each.",
		{ brightness: modulation, saturation: modulation, hue: modulation },
		{ brightness: 100, saturation: 75, hue: 100 },
	),
	colour("negate", "Invert the active frame's RGB channels, leaving alpha alone."),
	colour("negateGrayScale", "Invert RGB in grayscale pixels, leaving coloured pixels and alpha alone."),
	colour("normalize", "Stretch the intensity range using the codec's standard normalisation."),
	colour("opaque", "Replace pixels matching the target with the fill colour.", replaceColors, {
		target: "#000000",
		fill: "#275daa",
	}),
	colour(
		"posterize",
		"Limit each channel to the given number of levels, without dithering.",
		{ levels: integer(2, 32) },
		{ levels: 4 },
		"Limited to frames of at most 2,000,000 pixels.",
	),
	colour(
		"quantize",
		"Reduce the frame to a palette of at most the given number of colours.",
		{ colors: integer(2, 256) },
		{ colors: 32 },
		"Fixed sRGB quantisation, no dithering or error measurement. At most 2,000,000 pixels.",
		"adapted",
	),
	colour(
		"rangeThreshold",
		"Apply a band of white bounded by two linear transitions and surrounded by black.",
		{ lowBlack: percentage, lowWhite: percentage, highWhite: percentage, highBlack: percentage },
		{ lowBlack: 15, lowWhite: 25, highWhite: 75, highBlack: 85 },
		"Thresholds must be in ascending order.",
	),
	colour(
		"segment",
		"Cluster similar pixels using native histogram segmentation in sRGB.",
		{ clusterThreshold: number(0.1, 5), smoothingThreshold: number(0.1, 5) },
		{ clusterThreshold: 1, smoothingThreshold: 1.5 },
		"Fixed sRGB. Native segmentation can discard transparency. At most 1,000,000 pixels.",
		"adapted",
	),
	colour(
		"sepiaTone",
		"Colourise the active frame with a sepia tone and a threshold percentage.",
		{ threshold: percentage },
		{ threshold: 80 },
	),
	colour("sigmoidalContrast", "Increase contrast using a sigmoid with the given midpoint percentage.", sigmoid, {
		contrast: 5,
		midpoint: 50,
	}),
	colour(
		"solarize",
		"Invert intensities above the threshold percentage.",
		{ threshold: percentage },
		{ threshold: 50 },
		"Uses native channel defaults, which can also solarise alpha.",
	),
	colour(
		"threshold",
		"Convert intensities to black or white at the threshold percentage.",
		{ threshold: percentage },
		{ threshold: 50 },
	),
	colour(
		"tint",
		"Apply a solid colour tint with an equal strength percentage for RGB.",
		{ color: opaqueHex, strength: percentage },
		{ color: "#a88762", strength: 40 },
		"Geometry is built from numeric strength only; it is not supplied by the caller.",
		"adapted",
	),
	colour("transparent", "Make pixels matching the given colour transparent.", { color }, { color: "#000000" }),
	colour(
		"whiteThreshold",
		"Set samples above the threshold percentage to white.",
		{ threshold: percentage },
		{ threshold: 75 },
	),
];
