import { choice, nil, object, type PrimitiveSpec } from "./spec.ts";
export const compressionSpecs: readonly PrimitiveSpec[] = [
	{
		id: "image.setCompression",
		status: "adapted",
		effect: "mutate",
		args: object({ method: choice("none", "lzw", "zip") }),
		outputFormats: ["tiff"],
		result: nil,
		description: "Select none, LZW or ZIP compression for single-frame TIFF output.",
		example: { method: "lzw" },
		restrictions:
			"Requires TIFF output and exactly one frame. Set compression after any step that replaces the frame.",
	},
];
