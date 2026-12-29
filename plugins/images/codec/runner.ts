// The unprivileged codec process accepts bounded bytes, not workspace paths or code.
// ImageMagick policy adapted from PiClaw v4.1.3 (MIT). See vendor/PROVENANCE.md.
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { IMagickImage } from "@imagemagick/magick-wasm";
import { unpackFonts, type WorkspaceFace } from "./font-input.ts";
import { FONT_ERRORS, fontSelection } from "./font-types.ts";
import {
	formats,
	MAX_EDGE,
	MAX_FRAMES,
	MAX_HEADER,
	MAX_INPUT,
	MAX_JPEG_PIXELS,
	MAX_OUTPUT,
	MAX_PIXELS,
	type RasterFormat,
} from "./limits.ts";
import { runMagick } from "./magick-engine.ts";
import { initialiseMagick } from "./magick-runtime.ts";
import { editRaster } from "./raster-edit.ts";
import { detectRasterFormat, looksLikeSvg } from "./raster-format.ts";
import { svgRaster, textRaster } from "./svg.ts";
import type { InputFormat, Job, MagickJob, RasterCodecRequest, RasterCodecResult } from "./types.ts";
import { collect, frame, unframe } from "./wire.ts";

function checkImage(image: IMagickImage, request: RasterCodecRequest) {
	const { width, height, baseWidth, baseHeight, page } = image;
	const w = Math.max(width, baseWidth, page.width);
	const h = Math.max(height, baseHeight, page.height);
	if (
		!Number.isSafeInteger(w * h) ||
		width < 1 ||
		height < 1 ||
		w > MAX_EDGE ||
		h > MAX_EDGE ||
		w * h > request.maxPixels
	) {
		throw Error("Image dimensions exceed the pixel budget");
	}
	return w * h;
}

function inputMatches(bytes: Buffer, format: InputFormat) {
	return format === "svg" ? looksLikeSvg(bytes) : detectRasterFormat(bytes) === format;
}
async function processImage(
	job: Job,
	primary: Buffer,
	overlay: Buffer | undefined,
	fonts: readonly WorkspaceFace[],
): Promise<RasterCodecResult> {
	const { operation: op } = job;
	const rasterize = (bytes: Buffer, format: InputFormat, main: boolean) =>
		format === "svg"
			? svgRaster(
					bytes,
					main && op.action === "svg_render" ? op.width : undefined,
					main && op.action === "svg_render" ? op.height : undefined,
					main && op.action === "svg_render" ? op.density : undefined,
					fonts,
				)
			: Promise.resolve(bytes);
	if (
		!inputMatches(primary, job.input) ||
		!!overlay !== !!job.overlay ||
		(overlay && job.overlay && !inputMatches(overlay, job.overlay))
	) {
		throw Error("Image bytes do not match the selected format");
	}
	const bytes = await rasterize(primary, job.input, true);
	let layer: RasterCodecRequest["layer"];
	if (op.action === "text") {
		layer = {
			bytes: await textRaster(
				op.text!,
				op.text_size ?? 24,
				op.text_color ?? "#FFFFFF",
				fontSelection({ family: op.text_family, weight: op.text_weight, fontId: op.text_font_id }),
				fonts,
			),
			input: "png",
		};
	} else if (overlay && job.overlay) {
		layer = {
			bytes: await rasterize(overlay, job.overlay, false),
			input: job.overlay === "svg" ? "png" : job.overlay,
		};
	}
	const camera = job.input === "jpeg";
	await initialiseMagick(camera);
	return editRaster(
		{
			action: "edit",
			input: job.input === "svg" ? "png" : job.input,
			format: job.format,
			bytes,
			maxPixels: camera ? MAX_JPEG_PIXELS : MAX_PIXELS,
			autoOrient: true,
			operation: op,
			...(layer ? { layer } : {}),
		},
		checkImage,
	);
}

async function run(): Promise<Uint8Array[]> {
	const { header, bytes } = unframe(await collect(process.stdin, 4 + MAX_HEADER + 2 * MAX_INPUT));
	const { version, job, inputLength, overlayLength } = header as {
		version: number;
		job: Job | MagickJob;
		inputLength: number;
		overlayLength: number;
	};
	if (version !== 1 || !job || (job.action !== "process" && job.action !== "magick")) throw Error("Invalid job input");
	const { fonts, imageBytes } = unpackFonts(job.fonts, bytes);
	if (job.action === "magick") {
		await initialiseMagick(false);
		return resultFrame(await runMagick(job, imageBytes, fonts));
	}
	if (
		!job.operation ||
		!formats.includes(job.format as RasterFormat) ||
		!Number.isInteger(inputLength) ||
		!Number.isInteger(overlayLength) ||
		inputLength < 1 ||
		inputLength > MAX_INPUT ||
		overlayLength < 0 ||
		overlayLength > MAX_INPUT ||
		inputLength + overlayLength !== imageBytes.length
	)
		throw Error("Invalid job input");
	return resultFrame(
		await processImage(
			job,
			imageBytes.subarray(0, inputLength),
			overlayLength ? imageBytes.subarray(inputLength) : undefined,
			fonts,
		),
	);
}

function resultFrame({ bytes: encoded, images, ...result }: RasterCodecResult) {
	const parts = encoded ? [encoded] : (images ?? []);
	const lengths = parts.map(({ byteLength }) => byteLength);
	if (lengths.length > MAX_FRAMES || lengths.reduce((n, size) => n + size, 0) > MAX_OUTPUT)
		throw Error("Image output exceeds limit");
	return frame({ version: 1, ok: true, lengths, result }, parts);
}

// Only publish our own bounded, prepared messages. Never return decoder text or paths.
const known =
	/^(?:Image (?:dimensions exceed the pixel budget|frames exceed the pixel budget|bytes do not match the selected format|operation exceeds the pixel budget|output exceeds limit)|SVG (?:is outside the offline subset \(no external references, stylesheets or active content\)|exceeds the 5 MiB input limit|raster dimensions exceed the pixel limit|raster dimensions exceed the pixel budget|external resources are unavailable|raster exceeds the output budget)|Crop is outside the (?:input image|active frame)|Choose a frame explicitly or use GIF, WebP or TIFF output|The requested frame is unavailable|Image pipeline exceeds the aggregate work budget|Image pipeline measurements exceed the result budget|Images and auxiliary sources exceed the pixel budget|Overlay is larger than the input image|Text has no glyphs available in the bundled font|Text has empty raster bounds|Raster decoder reported a warning|Encoded image exceeds the output budget|Output frames exceed the pixel budget|Frame files exceed the output budget|Channel extraction to animated output requires a still frame|Frames do not fit inside the spritesheet|Supply one delay per frame, or a single delay\.|Specify a spritesheet layout with 2–64 frames)$/;
const knownFontErrors = new Set<string>(Object.values(FONT_ERRORS));
let outgoing: Uint8Array[];
try {
	outgoing = await run();
} catch (error) {
	const text = error instanceof Error ? error.message : "";
	outgoing = frame({
		version: 1,
		ok: false,
		error:
			text.length <= 160 && (known.test(text) || knownFontErrors.has(text))
				? text
				: "Image could not be processed within the codec limits",
	});
}
await pipeline(Readable.from(outgoing), process.stdout);
