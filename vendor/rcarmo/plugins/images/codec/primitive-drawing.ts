import {
	Drawables,
	FillRule,
	Gravity,
	type IMagickImage,
	type IPath,
	MagickColor,
	MagickColors,
	MagickGeometry,
	PaintMethod,
	PathLineToAbs,
	PathLineToRel,
	PathMoveToAbs,
	PathMoveToRel,
	Percentage,
	PixelInterpolateMethod,
	TextAlignment,
	TextDecoration,
} from "@imagemagick/magick-wasm";
import { drawCoordinateLimit } from "../magick/drawing.ts";
import type { Args } from "../magick/spec.ts";
import { FONT_ERRORS, fontSelection } from "./font-types.ts";
import { b, n, type PrimitiveContext, type PrimitiveHandlers, s } from "./primitives-api.ts";

const gravities = {
	baseline: Gravity.Undefined,
	northwest: Gravity.Northwest,
	north: Gravity.North,
	northeast: Gravity.Northeast,
	west: Gravity.West,
	center: Gravity.Center,
	east: Gravity.East,
	southwest: Gravity.Southwest,
	south: Gravity.South,
	southeast: Gravity.Southeast,
};
const paints = {
	point: PaintMethod.Point,
	replace: PaintMethod.Replace,
	floodfill: PaintMethod.Floodfill,
	fillToBorder: PaintMethod.FillToBorder,
	reset: PaintMethod.Reset,
};
const alignments = { left: TextAlignment.Left, center: TextAlignment.Center, right: TextAlignment.Right };
const decorations = {
	none: TextDecoration.None,
	underline: TextDecoration.Underline,
	overline: TextDecoration.Overline,
	lineThrough: TextDecoration.LineThrough,
};

const ink = (args: Args, fallback = "#000000") => new MagickColor(s(args, "color", fallback));
const gravity = (args: Args) => gravities[s(args, "gravity", "baseline") as keyof typeof gravities];
const font = (ctx: PrimitiveContext, args: Args, text?: string) => ctx.font(fontSelection(args), text);
const offset = (value: number) => (value < 0 ? `${value}` : `+${value}`);

type PathStep = { op: "moveToAbs" | "moveToRel" | "lineToAbs" | "lineToRel"; x: number; y: number };

function checkPath(steps: PathStep[]) {
	if (steps[0]?.op !== "moveToAbs") throw Error("A drawing path must start with an absolute move");
	let x = 0;
	let y = 0;
	let needsLine = false;
	for (const step of steps) {
		const move = step.op === "moveToAbs" || step.op === "moveToRel";
		if (move && needsLine) throw Error("Each drawing subpath needs a line");
		needsLine = move;
		if (step.op === "moveToRel" || step.op === "lineToRel") {
			x += step.x;
			y += step.y;
		} else {
			x = step.x;
			y = step.y;
		}
		if (Math.max(Math.abs(x), Math.abs(y)) > drawCoordinateLimit)
			throw Error("Drawing path exceeds the coordinate budget");
	}
	if (needsLine) throw Error("Each drawing subpath needs a line");
}

function explicitPath(step: PathStep): IPath {
	switch (step.op) {
		case "moveToAbs":
			return new PathMoveToAbs(step.x, step.y);
		case "moveToRel":
			return new PathMoveToRel(step.x, step.y);
		case "lineToAbs":
			return new PathLineToAbs(step.x, step.y);
		case "lineToRel":
			return new PathLineToRel(step.x, step.y);
	}
}

function fluentPath(builder: Drawables, steps: PathStep[]) {
	const path = builder.paths();
	for (const step of steps) {
		switch (step.op) {
			case "moveToAbs":
				path.moveToAbs(step.x, step.y);
				break;
			case "moveToRel":
				path.moveToRel(step.x, step.y);
				break;
			case "lineToAbs":
				path.lineToAbs(step.x, step.y);
				break;
			case "lineToRel":
				path.lineToRel(step.x, step.y);
				break;
		}
	}
	path.drawables();
}

const stepsOf = (command: Args) => command.steps as PathStep[];

function preflightDraw(ctx: PrimitiveContext, frame: IMagickImage, commands: Args[]) {
	ctx.checkExtent(frame.width, frame.height);
	let work = 0;
	let segments = 0;
	let glyphs = 0;
	for (const command of commands) {
		switch (command.op) {
			case "path":
			case "paths": {
				const steps = stepsOf(command);
				checkPath(steps);
				segments += steps.length;
				work++;
				break;
			}
			case "rectangle":
			case "roundRectangle": {
				const width = n(command, "right") - n(command, "x");
				const height = n(command, "bottom") - n(command, "y");
				if (width < 1 || height < 1 || n(command, "radiusX") * 2 > width || n(command, "radiusY") * 2 > height)
					throw Error("Invalid drawing rectangle bounds or corner radii");
				work++;
				break;
			}
			case "text":
				glyphs += s(command, "text").length;
				work += 2;
				break;
			case "color":
				work += command.method === "point" ? 1 : 4;
				break;
			case "point":
			case "line":
				work++;
				break;
		}
	}
	if (work === 0) throw Error("A drawing list needs a shape, paint command or text");
	if (segments > 128 || glyphs > 512 || frame.width * frame.height * work > 96_000_000)
		throw Error("Drawing list exceeds the work budget");
}

function draw(ctx: PrimitiveContext, args: Args) {
	const frame = ctx.image();
	const commands = args.commands as Args[];
	preflightDraw(ctx, frame, commands);
	const builder = new Drawables();
	let installedFont = false;
	let selectedFont = fontSelection({});
	for (const cmd of commands) {
		const x = n(cmd, "x");
		const y = n(cmd, "y");
		switch (cmd.op) {
			case "borderColor":
				builder.borderColor(ink(cmd));
				break;
			case "color":
				builder.color(x, y, paints[s(cmd, "method") as keyof typeof paints]);
				break;
			case "fillColor":
				builder.fillColor(ink(cmd));
				break;
			case "fillOpacity":
				builder.fillOpacity(new Percentage(n(cmd, "percent")));
				break;
			case "fillRule":
				builder.fillRule(cmd.rule === "evenOdd" ? FillRule.EvenOdd : FillRule.NonZero);
				break;
			case "font":
				selectedFont = fontSelection(cmd);
				builder.font(ctx.font(selectedFont));
				installedFont = true;
				break;
			case "fontPointSize":
				builder.fontPointSize(n(cmd, "size"));
				break;
			case "gravity":
				builder.gravity(gravity(cmd));
				break;
			case "line":
				builder.line(x, y, n(cmd, "toX"), n(cmd, "toY"));
				break;
			case "path":
				builder.path(stepsOf(cmd).map(explicitPath));
				break;
			case "paths":
				fluentPath(builder, stepsOf(cmd));
				break;
			case "point":
				builder.point(x, y);
				break;
			case "rectangle":
				builder.rectangle(x, y, n(cmd, "right"), n(cmd, "bottom"));
				break;
			case "roundRectangle":
				builder.roundRectangle(x, y, n(cmd, "right"), n(cmd, "bottom"), n(cmd, "radiusX"), n(cmd, "radiusY"));
				break;
			case "strokeColor":
				builder.strokeColor(ink(cmd));
				break;
			case "strokeDashArray":
				builder.strokeDashArray(cmd.dash as number[]);
				break;
			case "strokeDashOffset":
				builder.strokeDashOffset(n(cmd, "offset"));
				break;
			case "strokeWidth":
				builder.strokeWidth(n(cmd, "width"));
				break;
			case "text":
				if (!installedFont) {
					builder.font(ctx.font(selectedFont));
					installedFont = true;
				}
				if (selectedFont.fontId) ctx.font(selectedFont, s(cmd, "text"));
				// The native DrawAnnotation escapes quote delimiters in this literal.
				builder.text(x, y, s(cmd, "text"));
				break;
			case "textAlignment":
				builder.textAlignment(alignments[s(cmd, "alignment") as keyof typeof alignments]);
				break;
			case "textAntialias":
				if (b(cmd, "enabled")) builder.enableTextAntiAlias();
				else builder.disableTextAntiAlias();
				break;
			case "textDecoration":
				builder.textDecoration(decorations[s(cmd, "decoration") as keyof typeof decorations]);
				break;
			case "textInterlineSpacing":
				builder.textInterlineSpacing(n(cmd, "spacing"));
				break;
			case "textInterwordSpacing":
				builder.textInterwordSpacing(n(cmd, "spacing"));
				break;
			case "textKerning":
				builder.textKerning(n(cmd, "spacing"));
				break;
			case "textUnderColor":
				builder.textUnderColor(ink(cmd));
				break;
			default:
				throw Error("Unknown drawing command");
		}
	}
	// The pinned builder calls image.draw(IDrawable[]) with just its known adapter instances.
	builder.draw(frame);
	return null;
}

function withTextStyle(ctx: PrimitiveContext, frame: IMagickImage, args: Args, text: string, render: () => void) {
	const settings = frame.settings;
	const { font: previousFont, fontPointsize, fillColor, strokeColor, strokeWidth } = settings;
	const trustedFont = font(ctx, args, text);
	try {
		settings.font = trustedFont;
		settings.fontPointsize = n(args, "size", 16);
		settings.fillColor = ink(args);
		settings.strokeColor = MagickColors.Transparent;
		settings.strokeWidth = 0;
		render();
	} finally {
		settings.font = previousFont;
		settings.fontPointsize = fontPointsize;
		settings.fillColor = fillColor;
		settings.strokeColor = strokeColor;
		settings.strokeWidth = strokeWidth;
	}
}

function preflightPolaroid(ctx: PrimitiveContext, frame: IMagickImage, size: number, caption: string, angle: number) {
	// ImageMagick 7f2697b visual-effects.c: caption fit, border, transposed wave
	// (+2% width), 2px-sigma shadow (+8px), best-fit rotation then a trim.
	// The caption wrapper can break between characters. At most one line per
	// UTF-16 code unit, plus one; four em plus four pixels bounds the qualified bundled faces' line boxes
	// at the fixed DrawingSettings default resolution, including hinted rounding.
	const border = Math.max(10, Math.ceil(Math.max(frame.width, frame.height) / 25));
	const captionHeight = (caption.length + 1) * (4 * size + 4);
	const width = Math.ceil((frame.width + 2 * border) * 1.02) + 10;
	const height = frame.height + 2 * border + captionHeight + 10;
	const radians = (Math.abs(angle) * Math.PI) / 180;
	const c = Math.cos(radians);
	const s = Math.sin(radians);
	ctx.checkExtent(width, height);
	ctx.checkExtent(
		Math.max(width, Math.ceil(width * c + height * s) + 4),
		Math.max(height, Math.ceil(width * s + height * c) + 4),
	);
}

export const drawingHandlers: PrimitiveHandlers = {
	"image.annotate": (ctx, args) => {
		const frame = ctx.image();
		ctx.checkExtent(frame.width, frame.height);
		// Only the numeric offsets can reach the geometry parser; no caller geometry string.
		const bounds = new MagickGeometry(`${offset(n(args, "x"))}${offset(n(args, "y"))}`);
		const text = s(args, "text");
		withTextStyle(ctx, frame, args, text, () => frame.annotate(text, bounds, gravity(args), n(args, "angle")));
		return null;
	},
	"image.draw": draw,
	"drawables.fontTypeMetrics": (ctx, args) => {
		// The binding creates a fixed 1×1 transparent XC canvas. Its internal coder
		// is read-only and never accepted as a caller input or output format.
		ctx.checkExtent(1, 1);
		const metrics = new Drawables()
			.font(font(ctx, args, s(args, "text")))
			.fontPointSize(n(args, "size", 16))
			.fontTypeMetrics(s(args, "text"), false);
		if (!metrics) throw Error(FONT_ERRORS.parse);
		const { ascent, descent, maxHorizontalAdvance, textHeight, textWidth, underlinePosition, underlineThickness } =
			metrics;
		return { ascent, descent, maxHorizontalAdvance, textHeight, textWidth, underlinePosition, underlineThickness };
	},
	"image.polaroid": (ctx, args) => {
		const frame = ctx.image();
		const caption = s(args, "caption");
		const angle = n(args, "angle");
		preflightPolaroid(ctx, frame, n(args, "size", 16), caption, angle);
		if (args.fontId !== undefined) throw Error(FONT_ERRORS.selection);
		withTextStyle(ctx, frame, args, caption, () => {
			frame.borderColor = MagickColors.White;
			frame.backgroundColor = MagickColors.Black;
			frame.polaroid(caption, angle, PixelInterpolateMethod.Bilinear);
		});
		frame.resetPage();
		ctx.checkExtent(frame.width, frame.height);
		return null;
	},
};
