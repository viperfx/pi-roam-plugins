import {
	type Args,
	array,
	boolean,
	choice,
	color,
	edge,
	integer,
	nil,
	noArgs,
	number,
	object,
	type PrimitiveSpec,
	sourceId,
	string,
} from "./spec.ts";

// Closed names and values. Never expose a value read from the input unless it matches these labels.
export const layerLabels = ["draft", "proof", "approved"] as const;
export const layerArtifact = "pi-roam-stage";
const label = choice(...layerLabels);
const artifact = choice(layerArtifact);
const attribute = choice("label", "comment");
const profile = choice("icc");
const coordinate = integer(0, 16_383);
const offset = integer(-16_384, 16_384);
const fill = { color, x: coordinate, y: coordinate, target: color };
const compose = choice("over", "multiply", "screen");
const gain = array(number(0.25, 1), 3, 3);
const rgbColor = string(7, 7, "^#[0-9a-fA-F]{6}$");
const readOnlyProfileSummary = object({ present: boolean, bytes: integer(0, 5 * 1024 * 1024) });

function layer(
	method: string,
	effect: PrimitiveSpec["effect"],
	args: PrimitiveSpec["args"],
	description: string,
	example: Args = {},
	options: Pick<PrimitiveSpec, "result" | "restrictions" | "sourceFields"> = { result: nil },
): PrimitiveSpec {
	return { id: `image.${method}`, status: "adapted", effect, args, description, example, ...options };
}
const source = { sourceFields: ["source"], result: nil };
const cloneBounds = object({ x: coordinate, y: coordinate, width: edge, height: edge });
const profileSource = object({ kind: profile, source: sourceId });
const profileSourceOptions = {
	...source,
	restrictions:
		"Use an RGB matrix/shaper ICC up to 1 MiB from a pre-authorised still raster. Only numeric colour tags are copied, not text or hardware identifiers.",
};

export const layerSpecs: readonly PrimitiveSpec[] = [
	layer(
		"clut",
		"mutate",
		object({ source: sourceId }),
		"Map RGB channels through a horizontal lookup strip.",
		{ source: "lookup" },
		{
			...source,
			restrictions:
				"The source must be 1 pixel tall and 2–256 pixels wide. Uses bilinear interpolation; does not map alpha.",
		},
	),
	layer(
		"colorDecisionList",
		"mutate",
		object({ gain }),
		"Scale red, green and blue by three gains using an internal ASC CDL template.",
		{ gain: [0.8, 1, 0.9] },
		{ result: nil, restrictions: "Only slope varies. No XML or paths are accepted." },
	),
	layer(
		"colorMatrix",
		"mutate",
		object({ coefficients: array(number(-2, 2), 9, 9) }),
		"Mix RGB with a 3×3 row-major matrix, preserving alpha.",
		{ coefficients: [0, 0, 1, 0, 1, 0, 1, 0, 0] },
	),
	layer(
		"composite",
		"mutate",
		object({ source: sourceId, compose, x: offset, y: offset }),
		"Composite a still raster with an explicit pixel offset.",
		{ source: "overlay", compose: "over", x: 8, y: 8 },
		source,
	),
	layer(
		"compositeGravity",
		"mutate",
		object({ source: sourceId, compose, gravity: choice("center", "northwest", "southeast") }),
		"Align and composite a still raster by gravity.",
		{ source: "overlay", compose: "over", gravity: "center" },
		source,
	),
	layer(
		"convolve",
		"mutate",
		object({ preset: choice("box-blur", "sharpen") }),
		"Apply a fixed 3×3 convolution kernel.",
		{ preset: "box-blur" },
	),
	layer(
		"distort",
		"mutate",
		object({ degrees: number(-180, 180) }),
		"Rotate inside a fixed-size viewport using the scale–rotate–translate distortion preset.",
		{ degrees: 15 },
		{ result: nil, restrictions: "No best-fit, arbitrary transform, or viewport expansion." },
	),
	layer(
		"evaluate",
		"mutate",
		object({ channel: choice("rgb", "red", "green", "blue"), multiplier: number(0, 4) }),
		"Multiply the selected RGB samples by a numeric factor.",
		{ channel: "rgb", multiplier: 0.8 },
	),
	layer(
		"floodFill",
		"mutate",
		object(fill, ["color", "x", "y"]),
		"Fill a connected region from a seed, optionally matching a specific colour.",
		{ color: "#DD0000", x: 0, y: 0 },
	),
	layer(
		"fx",
		"mutate",
		object({ preset: choice("invert", "square") }),
		"Apply a fixed RGB formula to each pixel.",
		{ preset: "invert" },
		{ result: nil, restrictions: "No caller expression; limited to 1 million pixels." },
	),
	layer(
		"haldClut",
		"mutate",
		object({ source: sourceId }),
		"Apply an RGB Hald lookup table from a still raster.",
		{ source: "lookup" },
		{ ...source, restrictions: "The source must be square with side length equal to level³ (levels 2–8)." },
	),
	layer("inverseFloodFill", "mutate", object(fill), "Fill from a seed up to pixels matching the boundary colour.", {
		color: "#DD0000",
		x: 0,
		y: 0,
		target: "#000000",
	}),
	layer(
		"kmeans",
		"mutate",
		object({ seeds: array(rgbColor, 2, 8), iterations: integer(1, 8) }),
		"Reduce the palette using explicit initial cluster colours.",
		{ seeds: ["#000000", "#FFFFFF"], iterations: 3 },
	),
	layer(
		"morphology",
		"mutate",
		object({ method: choice("erode", "dilate"), iterations: integer(1, 4) }),
		"Erode or dilate RGB with a fixed 3×3 Diamond kernel.",
		{ method: "dilate", iterations: 1 },
	),
	layer(
		"orderedDither",
		"mutate",
		noArgs,
		"Dither RGB using the native built-in checkerboard threshold map.",
		{},
		{ result: nil, restrictions: "External threshold map configuration is not provided." },
	),
	layer("removeArtifact", "mutate", object({ name: artifact }), "Remove the plugin's in-memory stage marker.", {
		name: layerArtifact,
	}),
	layer("removeAttribute", "mutate", object({ name: attribute }), "Remove the label or comment property.", {
		name: "label",
	}),
	layer(
		"removeProfile",
		"mutate",
		object({ kind: profile }),
		"Remove the ICC colour profile without converting pixels.",
		{ kind: "icc" },
	),
	layer(
		"setArtifact",
		"mutate",
		object({ name: artifact, value: label }),
		"Set the plugin's in-memory stage marker.",
		{ name: layerArtifact, value: "proof" },
	),
	layer(
		"setAttribute",
		"mutate",
		object({ name: attribute, value: label }),
		"Set a label or comment to a predefined workflow label.",
		{ name: "label", value: "proof" },
	),
	layer(
		"setProfile",
		"mutate",
		profileSource,
		"Attach an ICC profile from a still raster to an unprofiled sRGB frame.",
		{ kind: "icc", source: "reference" },
		profileSourceOptions,
	),
	layer(
		"setWriteMask",
		"mutate",
		object({ source: sourceId }),
		"Set a write mask from a same-sized still raster. White protects pixels from writes; black permits writes.",
		{ source: "mask" },
		source,
	),
	layer(
		"stegano",
		"mutate",
		object({ source: sourceId }),
		"Embed a small image watermark in lower-order pixel bits.",
		{ source: "watermark" },
		{
			...source,
			restrictions:
				"The watermark may not exceed one quarter of the active frame's pixel area or 65,536 pixels. Lossy re-encoding can discard the watermark.",
		},
	),
	layer(
		"stereo",
		"mutate",
		object({ source: sourceId }),
		"Build an anaglyph from the active frame and a same-sized right image.",
		{ source: "right" },
		source,
	),
	layer(
		"getArtifact",
		"inspect",
		object({ name: artifact }),
		"Report the plugin's predefined stage marker, if recognised.",
		{ name: layerArtifact },
		{ result: object({ value: label, present: boolean }, ["present"]) },
	),
	layer(
		"getAttribute",
		"inspect",
		object({ name: attribute }),
		"Report a predefined label or comment; omit all other input text.",
		{ name: "label" },
		{ result: object({ value: label, present: boolean }, ["present"]) },
	),
	layer(
		"getColorProfile",
		"inspect",
		noArgs,
		"Report the presence and size of an ICC colour profile.",
		{},
		{ result: readOnlyProfileSummary },
	),
	layer(
		"getProfile",
		"inspect",
		object({ kind: profile }),
		"Report ICC profile presence and size, not profile contents.",
		{ kind: "icc" },
		{ result: readOnlyProfileSummary },
	),
	layer(
		"hasProfile",
		"inspect",
		object({ kind: profile }),
		"Check whether the active frame has an ICC profile.",
		{ kind: "icc" },
		{ result: boolean },
	),
	layer(
		"clone",
		"replaceImage",
		noArgs,
		"Copy and replace the active frame as a raster.",
		{},
		{
			result: nil,
			restrictions: "The raster copy does not retain in-memory artifacts, write masks or compression settings.",
		},
	),
	layer("cloneArea", "replaceImage", cloneBounds, "Copy a rectangle of pixels inside the active frame.", {
		x: 0,
		y: 0,
		width: 8,
		height: 8,
	}),
	layer(
		"cropToTiles",
		"replaceCollection",
		object({ width: edge, height: edge }),
		"Replace the collection with fixed-size tiles of the active frame, including smaller edge tiles.",
		{ width: 64, height: 64 },
	),
	layer(
		"getWriteMask",
		"replaceImage",
		noArgs,
		"Replace the active frame with its write mask; requires an existing mask.",
	),
	layer("integral", "replaceImage", noArgs, "Replace the active frame with its clamped summed-area image."),
	layer(
		"separate",
		"replaceCollection",
		noArgs,
		"Replace the collection with the active frame's red, green, and blue channels in separate grayscale images.",
		{},
		{ result: nil, restrictions: "Requires an RGB frame; excludes alpha and extra channels." },
	),
	layer(
		"uniqueColors",
		"replaceImage",
		noArgs,
		"Replace the active frame with a row containing each unique colour.",
		{},
		{ result: nil, restrictions: "Preflights for the worst case of one output column per input pixel." },
	),
	layer(
		"transformColorSpace",
		"mutate",
		profileSource,
		"Convert an ICC-tagged sRGB frame to the ICC colour space of a pre-authorised still raster.",
		{ kind: "icc", source: "reference" },
		profileSourceOptions,
	),
];
