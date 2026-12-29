import {
	ClassType,
	ColorSpace,
	ErrorMetric,
	type IChannelStatistics,
	type IMagickImage,
	PixelChannel,
} from "@imagemagick/magick-wasm";
import {
	MAX_COMPONENT_PIXELS,
	MAX_COMPONENT_REPLY,
	MAX_HASH_PIXELS,
	MAX_HISTOGRAM_PIXELS,
	MAX_HISTOGRAM_REPLY,
	MAX_MEASURE_PIXELS,
} from "../magick/measure.ts";
import { n, type PrimitiveContext, type PrimitiveHandlers, s } from "./primitives-api.ts";

function checkFrame(ctx: PrimitiveContext, image: IMagickImage, maxPixels?: number): IMagickImage {
	ctx.checkExtent(image.width, image.height);
	if (maxPixels !== undefined && image.width * image.height > maxPixels) {
		throw Error(`Active image primitive permits at most ${maxPixels} pixels per frame`);
	}
	return image;
}

function formatName(image: IMagickImage): string {
	return /^[A-Z0-9]{1,16}$/.test(image.format) ? image.format : "unknown";
}

function statisticsValue(stats: IChannelStatistics) {
	return {
		channel: stats.channel,
		depth: stats.depth,
		min: stats.minimum,
		max: stats.maximum,
		mean: stats.mean,
		standardDeviation: stats.standardDeviation,
		...(Number.isFinite(stats.entropy) ? { entropy: stats.entropy } : {}),
		...(Number.isFinite(stats.kurtosis) ? { kurtosis: stats.kurtosis } : {}),
		...(Number.isFinite(stats.skewness) ? { skewness: stats.skewness } : {}),
	};
}

export const measureHandlers: PrimitiveHandlers = {
	"image.compare": (ctx, args) => {
		const image = checkFrame(ctx, ctx.image(), MAX_MEASURE_PIXELS);
		const source = checkFrame(ctx, ctx.source(s(args, "source")), MAX_MEASURE_PIXELS);
		if (image.width !== source.width || image.height !== source.height) {
			throw Error("Compare requires frames of equal dimensions");
		}
		const metric = s(args, "metric") === "meanAbsolute" ? ErrorMetric.MeanAbsolute : ErrorMetric.RootMeanSquared;
		return image.compare(source, metric);
	},
	"image.connectedComponents": (ctx, args) => {
		const image = checkFrame(ctx, ctx.image(), MAX_COMPONENT_PIXELS);
		const connectivity = s(args, "connectivity") === "eight" ? 8 : 4;
		// Mutates in place. The frame limit bounds the worst case of one component per pixel.
		const components = image.connectedComponents(connectivity);
		return {
			componentCount: components.length,
			components: components
				.sort((a, b) => b.area - a.area || a.id - b.id)
				.slice(0, MAX_COMPONENT_REPLY)
				.map(({ id, area, x, y, width, height, centroid }) => ({
					id,
					area,
					x,
					y,
					width,
					height,
					centroidX: centroid.x,
					centroidY: centroid.y,
				})),
		};
	},
	"image.determineBitDepth": (ctx) => checkFrame(ctx, ctx.image(), MAX_MEASURE_PIXELS).determineBitDepth(),
	"image.formatExpression": (ctx, args) => {
		const image = checkFrame(ctx, ctx.image());
		switch (s(args, "preset", "dimensions")) {
			case "dimensions":
				return `${image.width}x${image.height}`;
			case "format":
				return formatName(image);
			case "depth":
				return String(image.depth);
			default:
				throw Error("Unknown image summary preset");
		}
	},
	"image.getColormapColor": (ctx, args) => {
		const image = checkFrame(ctx, ctx.image());
		const index = n(args, "index");
		if (image.classType !== ClassType.Pseudo || index >= image.colormapSize) {
			throw Error("Color index is outside the active frame's palette");
		}
		const color = image.getColormapColor(index);
		if (!color) throw Error("Codec did not return the requested palette color");
		return color.toString();
	},
	"image.histogram": (ctx) => {
		const image = checkFrame(ctx, ctx.image(), MAX_HISTOGRAM_PIXELS);
		const histogram = image.histogram();
		return {
			distinctColors: histogram.size,
			entries: Array.from(histogram, ([color, count]) => ({ color, count: Number(count) }))
				.sort((a, b) => b.count - a.count || (a.color < b.color ? -1 : a.color > b.color ? 1 : 0))
				.slice(0, MAX_HISTOGRAM_REPLY),
		};
	},
	"image.perceptualHash": (ctx) => {
		const image = checkFrame(ctx, ctx.image(), MAX_HASH_PIXELS);
		const hash = image.perceptualHash([ColorSpace.XyY, ColorSpace.HSB]);
		const project = (id: PixelChannel) => {
			const channel = hash.getChannel(id);
			if (!channel) throw Error("Codec omitted a perceptual hash channel");
			return {
				xyy: Array.from({ length: 7 }, (_, index) => channel.huPhash(ColorSpace.XyY, index)),
				hsb: Array.from({ length: 7 }, (_, index) => channel.huPhash(ColorSpace.HSB, index)),
			};
		};
		return { red: project(PixelChannel.Red), green: project(PixelChannel.Green), blue: project(PixelChannel.Blue) };
	},
	"image.statistics": (ctx) => {
		const image = checkFrame(ctx, ctx.image(), MAX_MEASURE_PIXELS);
		const stats = image.statistics();
		return {
			composite: statisticsValue(stats.composite()),
			channels: [
				PixelChannel.Red,
				PixelChannel.Green,
				PixelChannel.Blue,
				PixelChannel.Black,
				PixelChannel.Alpha,
			].flatMap((id) => {
				const channel = stats.getChannel(id);
				return channel ? [statisticsValue(channel)] : [];
			}),
		};
	},
	"image.toString": (ctx) => {
		const image = checkFrame(ctx, ctx.image());
		return `${formatName(image)} ${image.width}x${image.height}, ${image.depth}-bit${image.hasAlpha ? ", alpha" : ""}`;
	},
};
