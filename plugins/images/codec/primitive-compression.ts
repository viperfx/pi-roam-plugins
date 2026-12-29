import { CompressionMethod, MagickFormat } from "@imagemagick/magick-wasm";
import { type PrimitiveHandlers, s } from "./primitives-api.ts";

const methods = {
	none: CompressionMethod.NoCompression,
	lzw: CompressionMethod.LZW,
	zip: CompressionMethod.Zip,
} as const;
export const compressionHandlers: PrimitiveHandlers = {
	"image.setCompression": ({ collection, image }, args) => {
		if (collection().length !== 1) throw Error("TIFF compression selection requires exactly one frame");
		const frame = image();
		frame.setCompression(methods[s(args, "method") as keyof typeof methods]);
		// The TIFF writer otherwise drops a compression preference copied from the active frame.
		// This fixed define is not supplied by the caller or available for other output formats.
		frame.settings.setDefine(MagickFormat.Tiff, "preserve-compression", true);
		return null;
	},
};
