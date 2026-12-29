// Recipe examples adapted from PiClaw v4.1.3, copyright 2026 Rui Carmo (MIT).
import { int, type JsonValue, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";
import {
	BUNDLED_FAMILIES,
	FONT_FAMILIES,
	FONT_WEIGHTS,
	MAX_FONT,
	MAX_FONT_BYTES,
	MAX_FONTS,
} from "./codec/font-types.ts";
import { formats } from "./codec/limits.ts";
import { actionFields, type ImageProcessParams, imageActions, limits, PROCESS_TOOL } from "./contract.ts";
import { primitiveHelp } from "./magick/registry.ts";

const fontHelp = {
	default: "Inter Regular",
	families: FONT_FAMILIES.map((id) => ({ id, svgName: BUNDLED_FAMILIES[id].name })),
	weights: [...FONT_WEIGHTS],
	workspace: {
		declarations: "fonts: [{id,path}]",
		faces: MAX_FONTS,
		maxFileBytes: MAX_FONT,
		maxTotalBytes: MAX_FONT_BYTES,
		recipeSelector: "text_font_id",
		drawingSelector: "fontId",
		svgSelector: "Use the font's exact internal family and its actual weight and style.",
	},
};

export const HelpInput = obj({
	primitive: opt(str({ min: 1, max: 80 })),
	scope: opt(oneOf("magick", "image", "collection", "pixels", "drawing", "drawables", "paths")),
	query: opt(str({ max: 80 })),
	cursor: opt(int({ min: 0, max: 1000 })),
	limit: opt(int({ min: 1, max: 50 })),
	operation: opt(str({ min: 1, max: 40 })),
	workflow: opt(str({ min: 1, max: 40 })),
});
export const workflows = {
	thumbnail: {
		description: "Fit a photo inside a 320 px box without enlargement.",
		calls: [
			{
				action: "resize",
				input: "photo.jpg",
				output: "thumbnail.webp",
				width: 320,
				height: 320,
				fit: "inside",
				quality: 72,
				strip_metadata: true,
			},
		],
	},
	convert_to_png: {
		description: "Convert artwork to PNG and keep transparency.",
		calls: [{ action: "convert", input: "artwork.webp", output: "artwork.png", strip_metadata: true }],
	},
	optimize_photo: {
		description: "Re-encode a JPEG at lower quality without changing dimensions.",
		calls: [{ action: "optimize", input: "photo.jpg", output: "optimized.jpg", quality: 75, strip_metadata: true }],
	},
	square_avatar: {
		description: "Centre-crop a raster image for a square avatar.",
		calls: [{ action: "resize", input: "portrait.png", output: "avatar.png", width: 256, height: 256, fit: "cover" }],
	},
	transparent_icon: {
		description: "Render an SVG icon to a transparent PNG.",
		calls: [
			{
				action: "svg_render",
				input: "icon.svg",
				output: "icon.png",
				width: 192,
				height: 192,
				preserve_transparency: true,
			},
		],
	},
	web_preview: {
		description: "Resize a screenshot and place a label on the result.",
		calls: [
			{
				action: "resize",
				input: "screenshot.png",
				output: "preview.webp",
				width: 1280,
				height: 720,
				fit: "inside",
				quality: 80,
			},
			{ action: "text", input: "preview.webp", output: "labelled.webp", text: "Preview", gravity: "southeast" },
		],
	},
	watermark: {
		description: "Place a transparent badge that fits over a photo.",
		calls: [
			{
				action: "composite",
				input: "photo.jpg",
				output: "watermarked.jpg",
				overlay: "badge.png",
				gravity: "southeast",
			},
		],
	},
	inspect_animation: {
		description: "Read frame metadata and extract individual PNGs for multiple frames.",
		calls: [
			{ action: "metadata", input: "animation.gif" },
			{ action: "frames", input: "animation.gif", output: "animation-frames" },
		],
	},
	spritesheet_gif: {
		description: "Split a horizontal strip into frames and loop the result.",
		calls: [
			{
				action: "spritesheet_to_gif",
				input: "strip.png",
				output: "animation.gif",
				frame_count: 4,
				delay: 120,
				loop: 0,
			},
		],
	},
} satisfies Record<string, { description: string; calls: ImageProcessParams[] }>;

export function help(
	options: import("@earendil-works/pi-roam/v1").Static<typeof HelpInput>,
): Record<string, JsonValue> {
	const { operation, workflow, primitive, scope, query, cursor, limit } = options;
	if (primitive || scope || query !== undefined || cursor !== undefined || limit !== undefined) {
		if (operation || workflow) throw Error("Choose primitive discovery or a compatibility recipe");
		if (primitive && (scope || query !== undefined || cursor !== undefined || limit !== undefined))
			throw Error("A primitive detail request does not accept search filters");
		return JSON.parse(JSON.stringify(primitiveHelp(options))) as Record<string, JsonValue>;
	}
	if (operation && workflow) throw Error("Specify either an operation or a workflow");
	if (operation) {
		const alias = operation === "grayscale" ? "greyscale" : operation === "normalise" ? "normalize" : operation;
		const action = imageActions.find((name) => name === alias);
		if (!action) throw Error("Unknown image operation; call help without arguments for the index");
		const details = actionFields(action);
		return {
			tool: PROCESS_TOOL,
			action,
			required: ["input", ...details.required],
			optional: [...details.fields.filter((key) => !details.required.includes(key)), "fonts"],
			group: details.group,
			description: details.note,
			...(action === "text" || action === "svg_render" ? { fonts: fontHelp } : {}),
		};
	}
	if (workflow) {
		if (!Object.hasOwn(workflows, workflow))
			throw Error("Unknown image workflow; call help without arguments for the index");
		const recipe = workflows[workflow as keyof typeof workflows];
		return {
			tool: PROCESS_TOOL,
			workflow,
			description: recipe.description,
			calls: JSON.parse(JSON.stringify(recipe.calls)) as JsonValue,
			next: "Replace the sample paths and run the calls in order.",
		};
	}
	const operations: Record<string, string[]> = {};
	for (const action of imageActions) {
		const group = actionFields(action).group;
		operations[group] ??= [];
		operations[group].push(action);
	}
	return {
		tool: PROCESS_TOOL,
		operations,
		workflows: Object.keys(workflows),
		inputFormats: [...formats, "svg"],
		outputFormats: [...formats],
		limits,
		fonts: fontHelp,
		primitives: "Set scope to magick for the paged binding inventory.",
	};
}
