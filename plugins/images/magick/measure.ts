import { pixelColor } from "./pixels.ts";
import { array, choice, edge, integer, noArgs, number, object, type PrimitiveSpec, sourceId, string } from "./spec.ts";

export const MAX_COMPONENT_PIXELS = 256;
export const MAX_COMPONENT_REPLY = 24;
export const MAX_HISTOGRAM_PIXELS = 4096;
export const MAX_HISTOGRAM_REPLY = 48;
export const MAX_MEASURE_PIXELS = 1_048_576;
export const MAX_HASH_PIXELS = 262_144;
const normalized = number(0, 1);
const quantumDepth = integer(1, 8);
const coordinate = integer(0, 16_383);
const finite = number(-Number.MAX_VALUE, Number.MAX_VALUE);
const component = object({
	id: integer(0, MAX_COMPONENT_PIXELS - 1),
	area: integer(1, MAX_COMPONENT_PIXELS),
	x: coordinate,
	y: coordinate,
	width: edge,
	height: edge,
	centroidX: number(0, 16_383),
	centroidY: number(0, 16_383),
});
const channelStatistics = object(
	{
		channel: integer(0, 64),
		depth: quantumDepth,
		min: number(0, 255),
		max: number(0, 255),
		mean: number(0, 255),
		standardDeviation: number(0, 255),
		entropy: finite,
		skewness: finite,
		kurtosis: finite,
	},
	["channel", "depth", "min", "max", "mean", "standardDeviation"],
);
const moments = array(finite, 7, 7);
const hashChannel = object({ xyy: moments, hsb: moments });

export const measureSpecs: readonly PrimitiveSpec[] = [
	{
		id: "image.compare",
		status: "adapted",
		effect: "inspect",
		args: object({ source: sourceId, metric: choice("meanAbsolute", "rootMeanSquared") }, ["source"]),
		result: normalized,
		sourceFields: ["source"],
		description:
			"Compare the active frame with the first frame of an authorised auxiliary source of equal dimensions. The default metric is rootMeanSquared; zero means no distortion.",
		example: { source: "reference", metric: "meanAbsolute" },
		restrictions: "Scalar distortion only; no difference-image overload. At most 1,048,576 pixels per image.",
	},
	{
		id: "image.connectedComponents",
		status: "adapted",
		effect: "mutate",
		args: object({ connectivity: choice("four", "eight") }, []),
		result: object({
			componentCount: integer(1, MAX_COMPONENT_PIXELS),
			components: array(component, 1, MAX_COMPONENT_REPLY),
		}),
		description:
			"Replace the active frame's pixels with component labels. Return the component count and the largest components (at most 24, breaking ties by label ID). The default is four-way connectivity.",
		example: { connectivity: "eight" },
		restrictions:
			"At most 256 pixels per active frame to bound the possible label count and native allocations. No threshold/artifact options.",
	},
	{
		id: "image.determineBitDepth",
		status: "direct",
		effect: "inspect",
		args: noArgs,
		result: quantumDepth,
		description: "Compute the bit depth needed to encode the frame's stored samples in the Q8 codec.",
		example: {},
		restrictions: "Uses the binding's default channels. At most 1,048,576 pixels.",
	},
	{
		id: "image.formatExpression",
		status: "adapted",
		effect: "inspect",
		args: object({ preset: choice("dimensions", "format", "depth") }, []),
		result: string(16),
		description: "Return one predefined summary: dimensions (default, WIDTHxHEIGHT), format, or stored depth.",
		example: { preset: "dimensions" },
		restrictions:
			"The expression interpreter is not invoked. No expression text, filename, or metadata expansion is accepted.",
	},
	{
		id: "image.getColormapColor",
		status: "adapted",
		effect: "inspect",
		args: object({ index: integer(0, 255) }),
		result: pixelColor,
		description:
			"Read one entry in the active frame's palette as an RGBA hex string or a CMYKA color string. The index must exist.",
		example: { index: 0 },
		restrictions: "Q8 indexed frames only (palette indices 0 to 255).",
	},
	{
		id: "image.histogram",
		status: "adapted",
		effect: "inspect",
		args: noArgs,
		result: object({
			distinctColors: integer(1, MAX_HISTOGRAM_PIXELS),
			entries: array(object({ color: pixelColor, count: integer(1, MAX_HISTOGRAM_PIXELS) }), 1, MAX_HISTOGRAM_REPLY),
		}),
		description:
			"Report the number of histogram colors and up to 48 entries, highest count first with color-string order for ties.",
		example: {},
		restrictions: "At most 4,096 pixels so the native histogram never builds more than 4,096 distinct color entries.",
	},
	{
		id: "image.perceptualHash",
		status: "adapted",
		effect: "inspect",
		args: noArgs,
		result: object({ red: hashChannel, green: hashChannel, blue: hashChannel }),
		description: "Return the seven Hu perceptual hash moments for each RGB channel in each of two color spaces.",
		example: {},
		restrictions: "Fixed XyY and HSB color spaces. At most 262,144 pixels.",
	},
	{
		id: "image.statistics",
		status: "adapted",
		effect: "inspect",
		args: noArgs,
		result: object({ composite: channelStatistics, channels: array(channelStatistics, 0, 5) }),
		description:
			"Report composite and present color/alpha channel statistics in 8-bit quantum units, using native channel IDs. Non-finite entropy, skewness and kurtosis are omitted.",
		example: {},
		restrictions: "Uses default channels with a projection limited to color and alpha. At most 1,048,576 pixels.",
	},
	{
		id: "image.toString",
		status: "adapted",
		effect: "inspect",
		args: noArgs,
		result: string(64),
		description:
			"Summarise the frame's format, dimensions, stored depth and alpha presence. No file names or metadata are returned.",
		example: {},
	},
];
