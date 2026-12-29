import { ClassType, type IMagickImage, PixelChannel } from "@imagemagick/magick-wasm";
import { MAX_PIXEL_SAMPLES } from "../magick/pixels.ts";
import type { Args } from "../magick/spec.ts";
import { n, type PrimitiveContext, type PrimitiveHandlers, s } from "./primitives-api.ts";

function activeFrame(ctx: PrimitiveContext): IMagickImage {
	const image = ctx.image();
	ctx.checkExtent(image.width, image.height);
	return image;
}

function rawChannels(image: IMagickImage): number {
	const channels = image.channelCount;
	if (!Number.isSafeInteger(channels) || channels < 1 || channels > 6) {
		throw Error("Unsupported raw pixel channel count");
	}
	return channels;
}

function rectangle(ctx: PrimitiveContext, args: Args, area: boolean, channels?: number) {
	const image = activeFrame(ctx);
	const x = n(args, "x");
	const y = n(args, "y");
	const width = area ? n(args, "width") : 1;
	const height = area ? n(args, "height") : 1;
	if (x + width > image.width || y + height > image.height) {
		throw Error("Pixel rectangle is outside the active frame");
	}
	const count = width * height * (channels ?? rawChannels(image));
	if (count > MAX_PIXEL_SAMPLES) throw Error("Pixel rectangle exceeds the 1,024-sample limit");
	return { image, x, y, width, height, count };
}

function copySamples(view: ArrayLike<number> | null, count: number): number[] {
	if (!view || view.length !== count) throw Error("Codec did not return the requested pixel samples");
	return Array.from(view);
}

function readBytes(ctx: PrimitiveContext, args: Args): number[] {
	const selected = s(args, "mapping", "RGBA");
	// Never forward a caller-provided mapping string to the binding.
	const mapping = selected === "RGB" ? "RGB" : selected === "I" ? "I" : "RGBA";
	const { image, x, y, width, height, count } = rectangle(ctx, args, true, mapping.length);
	return image.getPixels((pixels) => copySamples(pixels.toByteArray(x, y, width, height, mapping), count));
}

function writeSamples(image: IMagickImage, args: Args, count: number): Uint8Array {
	if (image.classType !== ClassType.Direct || image.metaChannelCount !== 0) {
		throw Error("Raw pixel writes require a direct-color frame without meta channels");
	}
	const samples = args.samples as number[];
	if (samples.length !== count) throw Error(`Raw pixel write requires exactly ${count} samples`);
	// The pinned scalar codec uses Q8. Select the Uint8Array overload explicitly.
	return Uint8Array.from(samples);
}

function pixelChannel(name: string): PixelChannel {
	switch (name) {
		case "red":
		case "gray":
		case "cyan":
			return PixelChannel.Red;
		case "green":
		case "magenta":
			return PixelChannel.Green;
		case "blue":
		case "yellow":
			return PixelChannel.Blue;
		case "black":
			return PixelChannel.Black;
		case "alpha":
			return PixelChannel.Alpha;
		case "index":
			return PixelChannel.Index;
		default:
			throw Error("Unknown pixel channel");
	}
}

export const pixelsHandlers: PrimitiveHandlers = {
	"image.getPixels": readBytes,
	"pixels.toByteArray": readBytes,
	"pixels.getArea": (ctx, args) => {
		const { image, x, y, width, height, count } = rectangle(ctx, args, true);
		return image.getPixels((pixels) => copySamples(pixels.getArea(x, y, width, height), count));
	},
	"pixels.getReadOnlyArea": (ctx, args) => {
		const { image, x, y, width, height, count } = rectangle(ctx, args, true);
		return image.getPixels((pixels) => copySamples(pixels.getReadOnlyArea(x, y, width, height), count));
	},
	"pixels.getChannelIndex": (ctx, args) => {
		const image = activeFrame(ctx);
		rawChannels(image);
		return image.getPixels((pixels) => pixels.getChannelIndex(pixelChannel(s(args, "channel"))));
	},
	"pixels.getColor": (ctx, args) => {
		const { image, x, y } = rectangle(ctx, args, false);
		return image.getPixels((pixels) => {
			const color = pixels.getColor(x, y);
			if (!color) throw Error("Codec did not return the requested pixel color");
			return color.toString();
		});
	},
	"pixels.getPixel": (ctx, args) => {
		const { image, x, y, count } = rectangle(ctx, args, false);
		return image.getPixels((pixels) => copySamples(pixels.getPixel(x, y), count));
	},
	"pixels.setArea": (ctx, args) => {
		const { image, x, y, width, height, count } = rectangle(ctx, args, true);
		const samples = writeSamples(image, args, count);
		image.getPixels((pixels) => pixels.setArea(x, y, width, height, samples));
		return null;
	},
	"pixels.setPixel": (ctx, args) => {
		const { image, x, y, count } = rectangle(ctx, args, false);
		const samples = writeSamples(image, args, count);
		image.getPixels((pixels) => pixels.setPixel(x, y, samples));
		return null;
	},
};
