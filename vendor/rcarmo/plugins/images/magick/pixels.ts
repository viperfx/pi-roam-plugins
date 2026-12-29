import { array, choice, edge, integer, nil, object, type PrimitiveSpec, string } from "./spec.ts";

export const MAX_PIXEL_SAMPLES = 1024;
export const pixelColor = string(40, 9, "^(#[0-9a-f]{8}|cmyka\\((?:[0-9]{1,3},){4}[01]\\.[0-9]{4}\\))$");
const coordinate = integer(0, 16_383);
const point = { x: coordinate, y: coordinate };
const size = { width: edge, height: edge };
const mapping = choice("RGB", "RGBA", "I");
const samples = array(integer(0, 255), 1, MAX_PIXEL_SAMPLES);
const byteRectangle = object({ ...point, ...size, mapping }, ["width", "height"]);
const rawRectangle = object({ ...point, ...size }, ["width", "height"]);
const byteRestrictions = "Active frame only; at most 1,024 samples per call. No custom mappings or native callbacks.";
const rawRestrictions = "Active frame only; channel counts from one to six, with at most 1,024 samples per call.";
const writeRestrictions =
	"Direct-color active frames without meta channels only. Supply one sample per native channel per pixel, at most 1,024. Indexed frames must be converted first.";

export const pixelsSpecs: readonly PrimitiveSpec[] = [
	{
		id: "image.getPixels",
		status: "adapted",
		effect: "inspect",
		args: byteRectangle,
		result: samples,
		description:
			"Export a rectangle as mapped bytes rather than exposing a pixel collection. x and y default to zero; mapping defaults to RGBA.",
		example: { width: 2, height: 2 },
		restrictions: byteRestrictions,
	},
	{
		id: "pixels.getArea",
		status: "adapted",
		effect: "inspect",
		args: rawRectangle,
		result: samples,
		description: "Read a rectangle as raw 8-bit channel samples, in native channel order. x and y default to zero.",
		example: { width: 2, height: 2 },
		restrictions: rawRestrictions,
	},
	{
		id: "pixels.getReadOnlyArea",
		status: "adapted",
		effect: "inspect",
		args: rawRectangle,
		result: samples,
		description: "Copy the native read-only area as raw 8-bit samples. x and y default to zero.",
		example: { width: 2, height: 2 },
		restrictions: rawRestrictions,
	},
	{
		id: "pixels.getChannelIndex",
		status: "direct",
		effect: "inspect",
		args: object({
			channel: choice("red", "green", "blue", "gray", "cyan", "magenta", "yellow", "black", "alpha", "index"),
		}),
		result: integer(-1, 5),
		description:
			"Report a native channel's zero-based offset, or −1 if absent. Red, gray and cyan share an identifier, as do green and magenta, and blue and yellow.",
		example: { channel: "alpha" },
		restrictions: rawRestrictions,
	},
	{
		id: "pixels.getColor",
		status: "adapted",
		effect: "inspect",
		args: object(point),
		result: pixelColor,
		description: "Read one pixel as an RGBA hex string or a CMYKA color string.",
		example: { x: 0, y: 0 },
		restrictions: rawRestrictions,
	},
	{
		id: "pixels.getPixel",
		status: "adapted",
		effect: "inspect",
		args: object(point),
		result: samples,
		description: "Read one pixel as raw 8-bit samples in native channel order.",
		example: { x: 0, y: 0 },
		restrictions: rawRestrictions,
	},
	{
		id: "pixels.setArea",
		status: "adapted",
		effect: "mutate",
		args: object({ ...point, ...size, samples }, ["width", "height", "samples"]),
		result: nil,
		description:
			"Set raw 8-bit channel samples in a rectangle, in row-major, native channel order. x and y default to zero.",
		example: { width: 2, height: 1, samples: [255, 0, 0, 255, 0, 255, 0, 255] },
		restrictions: writeRestrictions,
	},
	{
		id: "pixels.setPixel",
		status: "adapted",
		effect: "mutate",
		args: object({ ...point, samples }),
		result: nil,
		description: "Set one pixel's raw 8-bit samples in native channel order.",
		example: { x: 0, y: 0, samples: [255, 0, 0, 255] },
		restrictions: writeRestrictions,
	},
	{
		id: "pixels.toByteArray",
		status: "adapted",
		effect: "inspect",
		args: byteRectangle,
		result: samples,
		description:
			"Export a rectangle as RGB, RGBA or single-channel intensity bytes. x and y default to zero; mapping defaults to RGBA.",
		example: { width: 2, height: 2, mapping: "RGB" },
		restrictions: byteRestrictions,
	},
];
