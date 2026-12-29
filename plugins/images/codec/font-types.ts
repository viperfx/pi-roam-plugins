export const FONT_FAMILIES = ["inter", "niphra-sans", "niphra-serif", "niphra-mono"] as const;
export const FONT_WEIGHTS = ["regular", "bold"] as const;
export type FontFamily = (typeof FONT_FAMILIES)[number];
export type FontWeight = (typeof FONT_WEIGHTS)[number];
export type FontSelection = { family?: FontFamily; weight?: FontWeight; fontId?: string };
export type FontKind = "ttf" | "otf";
export type FontSource = { id: string; kind: FontKind; length: number };
export const MAX_FONTS = 4;
export const MAX_FONT = 2 * 1024 * 1024;
export const MAX_FONT_BYTES = 4 * 1024 * 1024;
export const FONT_ID = "^[A-Za-z][A-Za-z0-9_]{0,31}$(?![\\s\\S])";
const idPattern = new RegExp(FONT_ID);
export const validFontId = (id: unknown): id is string => typeof id === "string" && idPattern.test(id);
export const BUNDLED_FAMILIES = {
	inter: { name: "Inter", stem: "Inter" },
	"niphra-sans": { name: "Niphra Sans", stem: "NiphraSans" },
	"niphra-serif": { name: "Niphra Serif", stem: "NiphraSerif" },
	"niphra-mono": { name: "Niphra Mono", stem: "NiphraMono" },
} as const satisfies Record<FontFamily, { name: string; stem: string }>;
export function bundledFile(family: FontFamily = "inter", weight: FontWeight = "regular") {
	return `${BUNDLED_FAMILIES[family].stem}-${weight === "bold" ? "Bold" : "Regular"}.ttf`;
}
export const FONT_ERRORS = {
	selection: "Choose a bundled font family and weight, or a workspace fontId alone",
	missing: "The workspace fontId is not declared for this job",
	files: "Specify up to four distinct workspace font identifiers",
	likely: "Use a single static workspace TTF or OTF with a readable family name",
	directory: "Workspace font filenames must end in .ttf or .otf",
	budget: "Workspace fonts exceed their byte budget",
	duplicate: "Workspace font names conflict with another available font",
	svg: "SVG workspace fonts require a single available family and its exact weight and style",
	glyph: "The selected workspace font does not cover this text",
	parse: "The codec could not load the workspace font",
} as const;
export function fontSelection(args: { family?: unknown; weight?: unknown; fontId?: unknown }): FontSelection {
	const { family, weight, fontId } = args;
	if (fontId !== undefined) {
		if (family !== undefined || weight !== undefined || !validFontId(fontId)) throw Error(FONT_ERRORS.selection);
		return { fontId };
	}
	if (
		(family !== undefined && !FONT_FAMILIES.includes(family as FontFamily)) ||
		(weight !== undefined && !FONT_WEIGHTS.includes(weight as FontWeight))
	)
		throw Error(FONT_ERRORS.selection);
	return { family: (family ?? "inter") as FontFamily, weight: (weight ?? "regular") as FontWeight };
}
export function fontKind(bytes: Uint8Array): FontKind | undefined {
	if (bytes.length < 12) return;
	if (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0) return "ttf";
	if (bytes[0] === 79 && bytes[1] === 84 && bytes[2] === 84 && bytes[3] === 79) return "otf";
}
