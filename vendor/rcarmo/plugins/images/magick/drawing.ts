import { FONT_FAMILIES, FONT_ID, FONT_WEIGHTS, fontSelection } from "../codec/font-types.ts";
import {
	type Args,
	array,
	boolean,
	choice,
	integer,
	nil,
	number,
	object,
	type PrimitiveId,
	type PrimitiveSpec,
	type Rule,
	string,
	union,
} from "./spec.ts";

export const drawCoordinateLimit = 4096;
const pos = integer(-drawCoordinateLimit, drawCoordinateLimit);
const spacing = number(-16, 32);
const color = string(9, 7, String.raw`^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?(?![\s\S])`);
const bundled = { family: choice(...FONT_FAMILIES), weight: choice(...FONT_WEIGHTS) };
const font = { ...bundled, fontId: string(32, 1, FONT_ID) };
export function drawingFontSelections(id: PrimitiveId, args: Args) {
	if (id === "image.draw") return (args.commands as Args[]).filter(({ op }) => op === "font").map(fontSelection);
	if (id === "image.annotate" || id === "drawables.fontTypeMetrics" || id === "image.polaroid")
		return [fontSelection(args)];
	return [];
}
const gravity = choice(
	"baseline",
	"northwest",
	"north",
	"northeast",
	"west",
	"center",
	"east",
	"southwest",
	"south",
	"southeast",
);

// DrawAnnotation quotes and escapes the MVG literal itself. Separately exclude syntax
// used by InterpretImageProperties (especially Polaroid) and C-string/control bytes.
const scalar = String.raw`[^%@\\\x00-\x1f\x7f-\x9f\uD800-\uDFFF\u2028\u2029]`;
const plain = (max: number, lines: number) =>
	string(max, 1, String.raw`^(?=[\s\S]*\S)${scalar}+(?:\n${scalar}+){0,${lines - 1}}(?![\s\S])`);
const text = plain(128, 4);
const caption = plain(48, 1);
const metric = number(-32768, 32768);
const xy = { x: pos, y: pos };
const box = { ...xy, right: pos, bottom: pos };
const command = (name: string, fields: Record<string, Rule>) => object({ op: choice(name), ...fields });
const pathSteps = array(
	union(command("moveToAbs", xy), command("moveToRel", xy), command("lineToAbs", xy), command("lineToRel", xy)),
	2,
	32,
);
const commands = array(
	union(
		command("borderColor", { color }),
		command("color", { ...xy, method: choice("point", "replace", "floodfill", "fillToBorder", "reset") }),
		command("fillColor", { color }),
		command("fillOpacity", { percent: number(0, 100) }),
		command("fillRule", { rule: choice("evenOdd", "nonZero") }),
		object({ op: choice("font"), ...font }, ["op"]),
		command("fontPointSize", { size: integer(6, 96) }),
		command("gravity", { gravity }),
		command("line", { ...xy, toX: pos, toY: pos }),
		command("path", { steps: pathSteps }),
		command("paths", { steps: pathSteps }),
		command("point", xy),
		command("rectangle", box),
		command("roundRectangle", { ...box, radiusX: integer(1, 128), radiusY: integer(1, 128) }),
		command("strokeColor", { color }),
		command("strokeDashArray", { dash: array(integer(1, 64), 2, 8) }),
		command("strokeDashOffset", { offset: number(0, 64) }),
		command("strokeWidth", { width: number(0, 32) }),
		command("text", { ...xy, text }),
		command("textAlignment", { alignment: choice("left", "center", "right") }),
		command("textAntialias", { enabled: boolean }),
		command("textDecoration", { decoration: choice("none", "underline", "overline", "lineThrough") }),
		command("textInterlineSpacing", { spacing: number(0, 32) }),
		command("textInterwordSpacing", { spacing }),
		command("textKerning", { spacing }),
		command("textUnderColor", { color }),
	),
	1,
	32,
);

export const drawingSpecs: readonly PrimitiveSpec[] = [
	{
		id: "image.annotate",
		effect: "mutate",
		status: "adapted",
		args: object({ ...xy, text, ...font, gravity, size: integer(6, 96), angle: number(-45, 45), color }, [
			"x",
			"y",
			"text",
		]),
		result: nil,
		description:
			"Draw literal text at a numeric offset from the requested gravity, using a bundled face or a declared workspace font.",
		example: { x: 8, y: 22, text: "Café & tea", family: "niphra-serif", size: 16, color: "#242424" },
		restrictions:
			"Defaults to baseline gravity, Inter Regular, 16 points, black and no rotation. Up to four lines. Percent, at sign and backslash are rejected, not expanded. Set family and weight for a bundled face, or fontId for a declared workspace font. No raw geometry, host fonts or font paths.",
	},
	{
		id: "image.draw",
		effect: "mutate",
		status: "adapted",
		args: object({ commands }),
		result: nil,
		description: "Apply an ordered list of bounded drawing, styling and path commands to the active frame.",
		example: {
			commands: [
				{ op: "fillColor", color: "#53B8AA" },
				{ op: "rectangle", x: 8, y: 8, right: 40, bottom: 30 },
			],
		},
		restrictions:
			"State is local to this list. Paths start with an absolute move; subsequent absolute or relative moves and lines must stay within the coordinate budget. No draw scripts, caller callbacks or external resources. The font command accepts family and weight or an exclusive fontId. Percent, at sign and backslash are rejected in text.",
	},
	{
		id: "image.polaroid",
		effect: "mutate",
		status: "adapted",
		args: object({ caption, ...bundled, size: integer(6, 32), angle: number(-30, 30) }, ["caption"]),
		result: nil,
		description: "Make a captioned Polaroid with a white frame, dark shadow and optional tilt.",
		example: { caption: "Café", angle: 6 },
		restrictions:
			"Required single-line literal caption; ImageMagick may wrap it. Percent, at sign and backslash are rejected. Defaults to Inter Regular, 16 points and no tilt. Bundled fonts only. Bilinear interpolation only. A conservative intermediate extent must fit the pixel budget.",
	},
	{
		id: "drawables.fontTypeMetrics",
		effect: "inspect",
		status: "adapted",
		args: object({ text: plain(128, 1), size: integer(6, 96), ...font }, ["text"]),
		result: object({
			ascent: metric,
			descent: metric,
			maxHorizontalAdvance: metric,
			textHeight: metric,
			textWidth: metric,
			underlinePosition: metric,
			underlineThickness: metric,
		}),
		description: "Measure a single line of literal text in the chosen face without changing the image.",
		example: { text: "Café", weight: "bold", size: 18 },
		restrictions:
			"Defaults to Inter Regular and 16 points. Pass family and weight or a declared fontId. Percent, at sign and backslash are rejected. The codec creates a fixed 1×1 transparent measurement canvas; there is no caller-supplied canvas or font path.",
	},
];

const pathExample: Args = {
	op: "paths",
	steps: [
		{ op: "moveToAbs", x: 8, y: 8 },
		{ op: "lineToRel", x: 16, y: 0 },
		{ op: "lineToAbs", x: 8, y: 24 },
	],
};
const shapeExample: Args = { op: "rectangle", x: 8, y: 8, right: 36, bottom: 28 };
const pointExample: Args = { op: "point", x: 12, y: 12 };
const textExample = { op: "text", x: 8, y: 22, text: "Café" } satisfies Args;
const styleText = (style: Args, changes: Args): Args[] => [style, { ...textExample, ...changes }];
const strokeExample: Args = { op: "strokeColor", color: "#242424" };
const examples = {
	borderColor: [
		strokeExample,
		shapeExample,
		{ op: "borderColor", color: "#242424" },
		{ op: "fillColor", color: "#53B8AA" },
		{ op: "color", x: 12, y: 12, method: "fillToBorder" },
	],
	color: [{ op: "color", x: 8, y: 8, method: "point" }],
	fillColor: [{ op: "fillColor", color: "#53B8AA" }, shapeExample],
	fillOpacity: [{ op: "fillOpacity", percent: 45 }, shapeExample],
	fillRule: [{ op: "fillRule", rule: "nonZero" }, pathExample],
	font: [{ op: "font", weight: "bold" }, textExample],
	fontPointSize: [{ op: "fontPointSize", size: 18 }, textExample],
	gravity: [{ op: "gravity", gravity: "northwest" }, textExample],
	line: [strokeExample, { op: "line", x: 8, y: 8, toX: 36, toY: 8 }],
	path: [strokeExample, { ...pathExample, op: "path" }],
	paths: [strokeExample, pathExample],
	point: [pointExample],
	rectangle: [shapeExample],
	roundRectangle: [{ ...shapeExample, op: "roundRectangle", radiusX: 6, radiusY: 6 }],
	strokeColor: [strokeExample, shapeExample],
	strokeDashArray: [strokeExample, { op: "strokeDashArray", dash: [4, 3] }, shapeExample],
	strokeDashOffset: [
		strokeExample,
		{ op: "strokeDashArray", dash: [4, 3] },
		{ op: "strokeDashOffset", offset: 2 },
		shapeExample,
	],
	strokeWidth: [strokeExample, { op: "strokeWidth", width: 3 }, shapeExample],
	text: [textExample],
	textAlignment: styleText({ op: "textAlignment", alignment: "right" }, { x: 45 }),
	textAntialias: [{ op: "textAntialias", enabled: true }, textExample],
	textDecoration: [{ op: "textDecoration", decoration: "underline" }, textExample],
	textInterlineSpacing: styleText({ op: "textInterlineSpacing", spacing: 4 }, { text: "One\nTwo" }),
	textInterwordSpacing: styleText({ op: "textInterwordSpacing", spacing: 4 }, { text: "One Two" }),
	textKerning: [{ op: "textKerning", spacing: 3 }, textExample],
	textUnderColor: [{ op: "textUnderColor", color: "#53B8AA" }, textExample],
} satisfies Record<string, Args[]>;
const allPathSteps: Args[] = [
	strokeExample,
	{
		op: "paths",
		steps: [
			{ op: "moveToAbs", x: 8, y: 8 },
			{ op: "lineToAbs", x: 16, y: 8 },
			{ op: "moveToRel", x: 0, y: 8 },
			{ op: "lineToRel", x: 16, y: 0 },
		],
	},
];
const adapter = (commands: Args[]) => ({ id: "image.draw" as const, example: { commands } });

/** Each scoped member is discoverable via the actual callable ID and a complete command example. */
export const drawingAdapters: Readonly<Partial<Record<PrimitiveId, { id: PrimitiveId; example: Args }>>> = {
	"drawing.borderColor": adapter(examples.borderColor),
	"drawing.color": adapter(examples.color),
	"drawing.draw": adapter(examples.rectangle),
	"drawing.fillColor": adapter(examples.fillColor),
	"drawing.fillOpacity": adapter(examples.fillOpacity),
	"drawing.fillRule": adapter(examples.fillRule),
	"drawing.font": adapter(examples.font),
	"drawing.fontPointSize": adapter(examples.fontPointSize),
	"drawing.gravity": adapter(examples.gravity),
	"drawing.line": adapter(examples.line),
	"drawing.pathFinish": adapter(allPathSteps),
	"drawing.pathLineToAbs": adapter(allPathSteps),
	"drawing.pathLineToRel": adapter(allPathSteps),
	"drawing.pathMoveToAbs": adapter(allPathSteps),
	"drawing.pathMoveToRel": adapter(allPathSteps),
	"drawing.pathStart": adapter(allPathSteps),
	"drawing.point": adapter(examples.point),
	"drawing.rectangle": adapter(examples.rectangle),
	"drawing.roundRectangle": adapter(examples.roundRectangle),
	"drawing.strokeColor": adapter(examples.strokeColor),
	"drawing.strokeDashArray": adapter(examples.strokeDashArray),
	"drawing.strokeDashOffset": adapter(examples.strokeDashOffset),
	"drawing.strokeWidth": adapter(examples.strokeWidth),
	"drawing.text": adapter(examples.text),
	"drawing.textAlignment": adapter(examples.textAlignment),
	"drawing.textAntialias": adapter(examples.textAntialias),
	"drawing.textDecoration": adapter(examples.textDecoration),
	"drawing.textInterlineSpacing": adapter(examples.textInterlineSpacing),
	"drawing.textInterwordspacing": adapter(examples.textInterwordSpacing),
	"drawing.textKerning": adapter(examples.textKerning),
	"drawing.textUnderColor": adapter(examples.textUnderColor),
	"drawables.borderColor": adapter(examples.borderColor),
	"drawables.color": adapter(examples.color),
	"drawables.disableTextAntiAlias": adapter([{ op: "textAntialias", enabled: false }, textExample]),
	"drawables.draw": adapter(examples.rectangle),
	"drawables.enableTextAntiAlias": adapter(examples.textAntialias),
	"drawables.fillColor": adapter(examples.fillColor),
	"drawables.fillOpacity": adapter(examples.fillOpacity),
	"drawables.fillRule": adapter(examples.fillRule),
	"drawables.font": adapter(examples.font),
	"drawables.fontPointSize": adapter(examples.fontPointSize),
	"drawables.gravity": adapter(examples.gravity),
	"drawables.line": adapter(examples.line),
	"drawables.path": adapter(examples.path),
	"drawables.paths": adapter(examples.paths),
	"drawables.point": adapter(examples.point),
	"drawables.rectangle": adapter(examples.rectangle),
	"drawables.roundRectangle": adapter(examples.roundRectangle),
	"drawables.strokeColor": adapter(examples.strokeColor),
	"drawables.strokeDashArray": adapter(examples.strokeDashArray),
	"drawables.strokeDashOffset": adapter(examples.strokeDashOffset),
	"drawables.strokeWidth": adapter(examples.strokeWidth),
	"drawables.text": adapter(examples.text),
	"drawables.textAlignment": adapter(examples.textAlignment),
	"drawables.textDecoration": adapter(examples.textDecoration),
	"drawables.textInterlineSpacing": adapter(examples.textInterlineSpacing),
	"drawables.textInterwordSpacing": adapter(examples.textInterwordSpacing),
	"drawables.textKerning": adapter(examples.textKerning),
	"drawables.textUnderColor": adapter(examples.textUnderColor),
	"paths.drawables": adapter(allPathSteps),
	"paths.lineToAbs": adapter(allPathSteps),
	"paths.lineToRel": adapter(allPathSteps),
	"paths.moveToAbs": adapter(allPathSteps),
	"paths.moveToRel": adapter(allPathSteps),
};

const affinePending =
	"On the pinned renderer the affine command changes both the initial wand and the recorded draw list. A translation is applied twice; the wrapper does not offer a misleading transform.";
export const drawingPending: Readonly<Partial<Record<PrimitiveId, string>>> = {
	"drawing.affine": affinePending,
	"drawables.affine": affinePending,
};
