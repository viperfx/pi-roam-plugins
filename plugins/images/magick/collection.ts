import { MAX_FRAMES } from "../codec/limits.ts";
import {
	array,
	choice,
	color,
	integer,
	nil,
	noArgs,
	number,
	object,
	type PrimitiveId,
	type PrimitiveSpec,
	sourceId,
} from "./spec.ts";

function spec(
	method: string,
	effect: PrimitiveSpec["effect"],
	description: string,
	options: Pick<PrimitiveSpec, "args" | "example" | "restrictions" | "sourceFields"> = { args: noArgs, example: {} },
): PrimitiveSpec {
	return {
		id: `collection.${method}`,
		status: options.restrictions ? "adapted" : "direct",
		effect,
		result: nil,
		description,
		...options,
	};
}

const dither = choice("none", "floydSteinberg");
const smush = {
	args: object({ offset: integer(0, 256) }),
	example: { offset: 2 },
	restrictions:
		"Nonnegative spacing only. The prospective canvas and transparent-edge scan must fit the codec budgets.",
};
const coalesced = {
	args: noArgs,
	example: {},
	restrictions:
		"Requires at least two same-sized, zero-offset frames that fill their canvases. Coalesce first if needed.",
};

export const collectionSpecs: readonly PrimitiveSpec[] = [
	spec("appendHorizontally", "replaceImage", "Join frames side by side in collection order."),
	spec("appendVertically", "replaceImage", "Stack frames top to bottom in collection order."),
	spec(
		"clone",
		"replaceCollection",
		"Replace the collection with copies of all frames, retaining page geometry and animation controls.",
	),
	spec(
		"coalesce",
		"mutate",
		"Reconstruct full frames on the first frame's animation canvas using the frame disposal modes.",
		{
			args: noArgs,
			example: {},
			restrictions: "All frame rectangles must fit inside the first frame's animation canvas.",
		},
	),
	spec(
		"combine",
		"replaceImage",
		"Use the intensities of three frames as the red, green and blue channels in order.",
		{
			args: noArgs,
			example: {},
			restrictions:
				"Uses the explicit sRGB overload on exactly three equal-sized frames; no fourth alpha plane or meta channels.",
		},
	),
	spec(
		"deconstruct",
		"mutate",
		"Keep the first frame and crop later frames to their changed bounds. Identical frames may be removed.",
		coalesced,
	),
	spec("evaluate", "replaceImage", "Reduce corresponding pixels to one image using the selected calculation.", {
		args: object({ operator: choice("min", "max", "mean", "sum") }),
		example: { operator: "mean" },
		restrictions:
			"Uses at least two equal-sized frames with matching color and channel layouts. Only the listed deterministic operators are available.",
	}),
	spec("flatten", "replaceImage", "Composite frames in order onto the first frame's canvas, clipping outside it."),
	spec("fx", "replaceImage", "Apply a fixed pixel formula to two frames: average or absolute difference.", {
		args: object({ template: choice("average", "absoluteDifference") }),
		example: { template: "absoluteDifference" },
		restrictions:
			"Two equal-sized sRGB frames with matching channel layouts. Computes RGB only, preserving the first frame's alpha. No raw expressions or channel selection.",
	}),
	spec("merge", "replaceImage", "Composite frames onto the union of their positioned pixel rectangles."),
	spec(
		"montage",
		"replaceImage",
		"Center each frame in an equal-sized cell on a single contact sheet, in row order.",
		{
			args: object({ columns: integer(1, 16), gap: integer(0, 128), background: color }, ["columns"]),
			example: { columns: 2, gap: 4, background: "#FFFFFF" },
			restrictions:
				"Cells fit the largest frame without scaling; the gap defaults to zero and the background to white. One page only, with no labels, fonts, textures, borders or shadows.",
		},
	),
	spec("morph", "mutate", "Insert interpolated frames between successive originals.", {
		args: object({ between: integer(1, 16) }),
		example: { between: 2 },
		restrictions:
			"Requires at least two same-sized, zero-offset frames that fill their canvases and have matching color and channel layouts. Bound applies to originals plus interpolated frames.",
	}),
	spec(
		"mosaic",
		"replaceImage",
		"Composite on a canvas anchored at the origin and expand it to the right and down as needed.",
	),
	spec("optimize", "mutate", "Optimize animation frame rectangles and disposal modes.", coalesced),
	spec("optimizePlus", "mutate", "Optimize animation layers, allowing the codec to add or remove frames.", coalesced),
	spec("optimizeTransparency", "mutate", "Make pixels already provided by prior animation frames transparent.", {
		args: noArgs,
		example: {},
		restrictions: "Requires at least two frame rectangles that fit inside the first frame's animation canvas.",
	}),
	spec(
		"polynomial",
		"replaceImage",
		"Sum one coefficient times pixel value to an exponent per frame, on normalized channel values.",
		{
			args: object({ terms: array(object({ coefficient: number(-4, 4), exponent: integer(0, 4) }), 1, MAX_FRAMES) }),
			example: {
				terms: [
					{ coefficient: 0.75, exponent: 1 },
					{ coefficient: 0.25, exponent: 1 },
				],
			},
			restrictions:
				"Exactly one term per frame in order; frames must be the same size with matching color and channel layouts.",
		},
	),
	spec("quantize", "mutate", "Reduce all frames to a shared palette with at most the specified number of colors.", {
		args: object({ colors: integer(2, 256), dither }, ["colors"]),
		example: { colors: 32, dither: "none" },
		restrictions: "Supports no dithering (default) or Floyd–Steinberg. Does not report error measurements.",
	}),
	spec("remap", "mutate", "Map the collection's colors to the colors of an authorized palette image.", {
		args: object({ palette: sourceId, dither }, ["palette"]),
		example: { palette: "palette", dither: "none" },
		sourceFields: ["palette"],
		restrictions:
			"Palette is an auxiliary still image of at most 256 pixels. Supports no dithering (default) or Floyd–Steinberg.",
	}),
	spec("resetPage", "mutate", "Clear the virtual canvas and offsets of every frame without changing its pixels."),
	spec(
		"smushHorizontal",
		"replaceImage",
		"Join frames side by side, packing transparent edges and applying the specified spacing.",
		smush,
	),
	spec(
		"smushVertical",
		"replaceImage",
		"Stack frames top to bottom, packing transparent edges and applying the specified spacing.",
		smush,
	),
	spec("trimBounds", "mutate", "Rebase frame offsets and the virtual canvas to the union of the frame rectangles.", {
		args: noArgs,
		example: {},
		restrictions:
			"Changes only page geometry. The binding's result expects an image, but the native operation returns no image; the adapter applies the same page changes explicitly.",
	}),
];

export const collectionPending: Readonly<Partial<Record<PrimitiveId, string>>> = {
	"collection.complex":
		"ImageMagick returns a two-plane image list, but the 0.0.47 public callback only exposes the first image. No qualified two-plane adapter.",
};
