import {
	Channels,
	ColorSpace,
	CompositeOperator,
	DitherMethod,
	EvaluateOperator,
	type IMagickImage,
	MagickColor,
	MagickGeometry,
	MagickImage,
	Point,
	QuantizeSettings,
	type SyncImageCallback,
} from "@imagemagick/magick-wasm";
import type { Args } from "../magick/spec.ts";
import { MAX_EDGE, MAX_FRAMES, MAX_PIXELS } from "./limits.ts";
import { n, type PrimitiveContext, type PrimitiveHandlers, s } from "./primitives-api.ts";

type Frame = {
	width: number;
	height: number;
	baseWidth: number;
	baseHeight: number;
	x: number;
	y: number;
	pageWidth: number;
	pageHeight: number;
};
const tooLarge = () => Error("Image operation exceeds the pixel budget");

// Native resource limits and the child timeout still apply. In addition to output extents,
// cap algorithms with unusually high work per output pixel before calling the binding.
function checkWork(pixels: number, limit = 32_000_000) {
	if (!Number.isSafeInteger(pixels) || pixels > limit) throw tooLarge();
}

function input(ctx: PrimitiveContext, minimum = 1, maximum = MAX_FRAMES) {
	const images = ctx.collection();
	if (images.length < minimum || images.length > maximum)
		throw Error(`Image collection requires ${minimum === maximum ? minimum : `${minimum}–${maximum}`} frames`);
	const frames: Frame[] = [];
	let pixels = 0;
	for (const image of images) {
		const { width, height, page, baseWidth, baseHeight } = image;
		const { x, y, width: pageWidth, height: pageHeight } = page;
		if (![x, y].every((v) => Number.isSafeInteger(v) && Math.abs(v) <= MAX_EDGE)) throw tooLarge();
		const w = Math.max(width, baseWidth, pageWidth);
		const h = Math.max(height, baseHeight, pageHeight);
		ctx.checkExtent(w, h);
		pixels += w * h;
		frames.push({ width, height, baseWidth, baseHeight, x, y, pageWidth, pageHeight });
	}
	checkWork(pixels, MAX_PIXELS);
	return { images, frames, pixels, first: frames[0]! };
}

function sameSize(frames: Frame[], first: Frame) {
	if (!frames.every(({ width, height }) => width === first.width && height === first.height))
		throw Error("Image collection requires equal-sized frames");
}

function sameChannels(images: Iterable<IMagickImage>, first: IMagickImage) {
	const { channels, colorSpace } = first;
	for (const image of images) {
		const other = image.channels;
		if (
			image.colorSpace !== colorSpace ||
			image.metaChannelCount ||
			other.length !== channels.length ||
			!other.every((channel, i) => channel === channels[i])
		)
			throw Error("Image collection requires matching color and channel layouts");
	}
}

function fullFrames(frames: Frame[], first: Frame) {
	sameSize(frames, first);
	if (
		!frames.every(
			({ x, y, width, height, pageWidth, pageHeight }) =>
				x === 0 &&
				y === 0 &&
				(pageWidth === 0 || pageWidth === width) &&
				(pageHeight === 0 || pageHeight === height) &&
				pageWidth === first.pageWidth &&
				pageHeight === first.pageHeight,
		)
	)
		throw Error("Image collection requires coalesced frames");
}

function insideCanvas(frames: Frame[], width: number, height: number) {
	// Keep all rectangles on the canvas, including for disposal, rather than passing
	// through clipping of page offsets in the animation layer routines.
	if (
		!frames.every(
			(frame) => frame.x >= 0 && frame.y >= 0 && frame.x + frame.width <= width && frame.y + frame.height <= height,
		)
	)
		throw Error("Image collection frames must fit on the animation canvas");
}

function maxDimensions(frames: Frame[]) {
	return {
		width: Math.max(...frames.map((frame) => frame.width)),
		height: Math.max(...frames.map((frame) => frame.height)),
	};
}

function bounds(frames: Frame[]) {
	const x = Math.min(...frames.map((frame) => frame.x));
	const y = Math.min(...frames.map((frame) => frame.y));
	return {
		x,
		y,
		width: Math.max(...frames.map((frame) => frame.x + frame.width)) - x,
		height: Math.max(...frames.map((frame) => frame.y + frame.height)) - y,
	};
}

function joinExtent(frames: Frame[], vertical: boolean, offset = 0) {
	const max = maxDimensions(frames);
	const gaps = (frames.length - 1) * offset;
	return {
		width: vertical ? max.width : frames.reduce((sum, frame) => sum + frame.width, gaps),
		height: vertical ? frames.reduce((sum, frame) => sum + frame.height, gaps) : max.height,
	};
}

function checkOutput(
	ctx: PrimitiveContext,
	first: Frame,
	width: number,
	height: number,
	pageWidth = first.pageWidth,
	pageHeight = first.pageHeight,
) {
	ctx.checkExtent(Math.max(width, first.baseWidth, pageWidth), Math.max(height, first.baseHeight, pageHeight));
}

function checkAnimation(ctx: PrimitiveContext, frames: Frame[], width: number, height: number, count: number) {
	ctx.checkExtent(
		Math.max(width, ...frames.map((frame) => frame.baseWidth)),
		Math.max(height, ...frames.map((frame) => frame.baseHeight)),
		count,
	);
}

function checkSmush(ctx: PrimitiveContext, frames: Frame[], first: Frame, vertical: boolean, offset: number) {
	const { width, height } = joinExtent(frames, vertical, offset);
	// Smush allocates an untrimmed strip, scales the first page in CloneImage,
	// then shortens the visible strip without shrinking that page or cache.
	const pageWidth = Math.round((width / first.width) * first.pageWidth);
	const pageHeight = Math.round((height / first.height) * first.pageHeight);
	checkOutput(ctx, first, width, height, pageWidth, pageHeight);
	// Transparent-edge scans may visit both sides of each interior frame,
	// including virtual pixels in shorter frames.
	checkWork(2 * width * height, 4_000_000);
}

function replace(ctx: PrimitiveContext): SyncImageCallback<null> {
	return (image) => {
		ctx.replaceImage(image);
		return null;
	};
}

function optimizationExtent(ctx: PrimitiveContext, first: Frame, frames: Frame[], plus: boolean) {
	fullFrames(frames, first);
	// OptimizePlus may add one zero-delay duplicate during each transition.
	const resultFrames = plus ? frames.length * 2 - 1 : frames.length;
	checkAnimation(ctx, frames, first.width, first.height, resultFrames);
	checkWork(first.width * first.height * frames.length * (plus ? 12 : 8));
}

function quantizeSettings(args: Args, colors: number) {
	const settings = new QuantizeSettings();
	settings.colors = colors;
	settings.ditherMethod = s(args, "dither") === "floydSteinberg" ? DitherMethod.FloydSteinberg : DitherMethod.No;
	return settings;
}

type Term = { coefficient: number; exponent: number };

export const collectionHandlers: PrimitiveHandlers = {
	"collection.appendHorizontally": (ctx) => {
		const { images, frames, first, pixels } = input(ctx);
		const { width, height } = joinExtent(frames, false);
		checkOutput(ctx, first, width, height);
		checkWork(pixels + width * height);
		return images.appendHorizontally(replace(ctx));
	},
	"collection.appendVertically": (ctx) => {
		const { images, frames, first, pixels } = input(ctx);
		const { width, height } = joinExtent(frames, true);
		checkOutput(ctx, first, width, height);
		checkWork(pixels + width * height);
		return images.appendVertically(replace(ctx));
	},
	"collection.clone": (ctx) => {
		const { images } = input(ctx);
		return images.clone((clones): null => {
			ctx.replaceCollection(clones);
			return null;
		});
	},
	"collection.coalesce": (ctx) => {
		const { images, frames, first } = input(ctx);
		const width = first.pageWidth || first.width + Math.max(0, first.x);
		const height = first.pageHeight || first.height + Math.max(0, first.y);
		insideCanvas(frames, width, height);
		checkAnimation(ctx, frames, width, height, frames.length);
		checkWork(width * height * frames.length * 3);
		images.coalesce();
		return null;
	},
	"collection.combine": (ctx) => {
		const { images, frames, first, pixels } = input(ctx, 3, 3);
		sameSize(frames, first);
		if (Array.from(images).some((image) => image.metaChannelCount !== 0))
			throw Error("Image collection combine does not accept meta channels");
		checkWork(pixels * 2);
		return images.combine(ColorSpace.sRGB, replace(ctx));
	},
	"collection.deconstruct": (ctx) => {
		const { images, frames, first, pixels } = input(ctx, 2);
		fullFrames(frames, first);
		checkWork(pixels * 4);
		images.deconstruct();
		return null;
	},
	"collection.evaluate": (ctx, args) => {
		const { images, frames, first, pixels } = input(ctx, 2);
		sameSize(frames, first);
		sameChannels(images, images[0]!);
		checkWork(pixels, 8_000_000);
		const operator = s(args, "operator");
		const mode =
			operator === "min"
				? EvaluateOperator.Min
				: operator === "max"
					? EvaluateOperator.Max
					: operator === "sum"
						? EvaluateOperator.Sum
						: EvaluateOperator.Mean;
		return images.evaluate(mode, replace(ctx));
	},
	"collection.flatten": (ctx) => {
		const { images, first, pixels } = input(ctx);
		const width = first.pageWidth || first.width;
		const height = first.pageHeight || first.height;
		checkOutput(ctx, first, width, height);
		checkWork(pixels + width * height);
		return images.flatten(replace(ctx));
	},
	"collection.fx": (ctx, args) => {
		const { images, frames, first, pixels } = input(ctx, 2, 2);
		sameSize(frames, first);
		sameChannels(images, images[0]!);
		if (images[0]!.colorSpace !== ColorSpace.sRGB) throw Error("Image collection FX requires sRGB frames");
		checkWork(pixels, 1_000_000);
		const expression = s(args, "template") === "average" ? "(u[0]+u[1])/2" : "abs(u[0]-u[1])";
		return images.fx(expression, Channels.RGB, replace(ctx));
	},
	"collection.merge": (ctx) => {
		const { images, frames, first, pixels } = input(ctx);
		const { x, y, width, height } = bounds(frames);
		const pageWidth = first.pageWidth || width + Math.max(0, x);
		const pageHeight = first.pageHeight || height + Math.max(0, y);
		checkOutput(ctx, first, width, height, pageWidth, pageHeight);
		checkWork(pixels + width * height);
		return images.merge(replace(ctx));
	},
	"collection.montage": (ctx, args) => {
		const { images, frames, pixels } = input(ctx);
		const cell = maxDimensions(frames);
		const columns = Math.min(n(args, "columns"), frames.length);
		const rows = Math.ceil(frames.length / columns);
		const gap = n(args, "gap");
		const width = columns * cell.width + (columns - 1) * gap;
		const height = rows * cell.height + (rows - 1) * gap;
		ctx.checkExtent(width, height);
		checkWork(pixels * 2 + width * height);
		// The binding's montage merges all native pages into one image and does not
		// dispose the intermediate collection. Build one bounded plain grid instead.
		const canvas = MagickImage.create(new MagickColor(s(args, "background", "#FFFFFF")), width, height);
		try {
			for (const [index, frame] of frames.entries()) {
				const x = (index % columns) * (cell.width + gap) + Math.floor((cell.width - frame.width) / 2);
				const y = Math.floor(index / columns) * (cell.height + gap) + Math.floor((cell.height - frame.height) / 2);
				canvas.composite(images[index]!, CompositeOperator.Over, new Point(x, y));
			}
			ctx.replaceImage(canvas);
			return null;
		} finally {
			canvas.dispose();
		}
	},
	"collection.morph": (ctx, args) => {
		const { images, frames, first } = input(ctx, 2);
		fullFrames(frames, first);
		sameChannels(images, images[0]!);
		const between = n(args, "between");
		const resultFrames = frames.length + (frames.length - 1) * between;
		checkAnimation(ctx, frames, first.width, first.height, resultFrames);
		checkWork(first.width * first.height * resultFrames * 3);
		images.morph(between);
		return null;
	},
	"collection.mosaic": (ctx) => {
		const { images, frames, first, pixels } = input(ctx);
		const width = Math.max(first.pageWidth || first.width, ...frames.map((frame) => frame.x + frame.width));
		const height = Math.max(first.pageHeight || first.height, ...frames.map((frame) => frame.y + frame.height));
		checkOutput(ctx, first, width, height);
		checkWork(pixels + width * height);
		return images.mosaic(replace(ctx));
	},
	"collection.optimize": (ctx) => {
		const { images, frames, first } = input(ctx, 2);
		optimizationExtent(ctx, first, frames, false);
		images.optimize();
		return null;
	},
	"collection.optimizePlus": (ctx) => {
		const { images, frames, first } = input(ctx, 2);
		optimizationExtent(ctx, first, frames, true);
		images.optimizePlus();
		return null;
	},
	"collection.optimizeTransparency": (ctx) => {
		const { images, frames, first } = input(ctx, 2);
		// CloneImage uses the source size for both axes if either page axis is unset.
		const hasPageSize = first.pageWidth > 0 && first.pageHeight > 0;
		const width = hasPageSize ? first.pageWidth : first.width;
		const height = hasPageSize ? first.pageHeight : first.height;
		insideCanvas(frames, width, height);
		ctx.checkExtent(width, height);
		checkWork(width * height * frames.length * 4);
		images.optimizeTransparency();
		return null;
	},
	"collection.polynomial": (ctx, args) => {
		const { images, frames, first, pixels } = input(ctx);
		sameSize(frames, first);
		sameChannels(images, images[0]!);
		checkWork(pixels, 4_000_000);
		const terms = args.terms as Term[];
		if (terms.length !== frames.length) throw Error("Image collection needs one polynomial term per frame");
		// Native PolynomialImage reads 2*j and 2*j+1 for each input image j
		// (up to the count supplied by the binding), so always supply both values.
		return images.polynomial(
			terms.flatMap(({ coefficient, exponent }) => [coefficient, exponent]),
			replace(ctx),
		);
	},
	"collection.quantize": (ctx, args) => {
		const { images, pixels } = input(ctx);
		checkWork(pixels, 4_000_000);
		images.quantize(quantizeSettings(args, n(args, "colors")));
		return null;
	},
	"collection.remap": (ctx, args) => {
		const { images, pixels } = input(ctx);
		checkWork(pixels, 4_000_000);
		const palette = ctx.source(s(args, "palette"));
		ctx.checkExtent(palette.width, palette.height);
		if (palette.width * palette.height > 256) throw Error("Image collection palette must not exceed 256 pixels");
		images.remap(palette, quantizeSettings(args, 256));
		return null;
	},
	"collection.resetPage": (ctx) => {
		input(ctx).images.resetPage();
		return null;
	},
	"collection.smushHorizontal": (ctx, args) => {
		const { images, frames, first } = input(ctx);
		const offset = n(args, "offset");
		checkSmush(ctx, frames, first, false, offset);
		return images.smushHorizontal(offset, replace(ctx));
	},
	"collection.smushVertical": (ctx, args) => {
		const { images, frames, first } = input(ctx);
		const offset = n(args, "offset");
		checkSmush(ctx, frames, first, true, offset);
		return images.smushVertical(offset, replace(ctx));
	},
	"collection.trimBounds": (ctx) => {
		const { images, frames } = input(ctx);
		const { x, y, width, height } = bounds(frames);
		checkAnimation(ctx, frames, width, height, frames.length);
		for (const [index, frame] of frames.entries())
			images[index]!.page = new MagickGeometry(frame.x - x, frame.y - y, width, height);
		return null;
	},
};
