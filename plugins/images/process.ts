import { FONT_ERRORS } from "./codec/font-types.ts";
import { formats, MAX_INPUT, type RasterFormat } from "./codec/limits.ts";
import { detectRasterFormat, looksLikeSvg } from "./codec/raster-format.ts";
import type { InputFormat, Operation } from "./codec/types.ts";
import { type ImageProcessParams, type ImageProcessResult, normaliseOperation } from "./contract.ts";
import type { RunCodec } from "./run-codec.ts";
import { defaultOutput, relativeNames, type SessionFiles } from "./session-files.ts";

import { readWorkspaceFonts, workspaceFonts } from "./workspace-fonts.ts";

export function outputFormat(name: string): RasterFormat | undefined {
	const ext = name.split(".").slice(1).at(-1)?.toLowerCase();
	return ext === "jpg" ? "jpeg" : ext === "tif" ? "tiff" : formats.find((format) => format === ext);
}
export function signature(bytes: Buffer): InputFormat {
	const format = detectRasterFormat(bytes);
	if (format) return format;
	if (looksLikeSvg(bytes)) return "svg";
	throw Error("Image does not match JPEG, PNG, WebP, GIF, TIFF, AVIF or supported SVG");
}

export async function processImage(
	raw: ImageProcessParams,
	files: SessionFiles,
	run: RunCodec,
): Promise<ImageProcessResult> {
	const args = normaliseOperation(raw);
	const fonts = workspaceFonts(args.fonts);
	if (args.text_font_id && !fonts.some(({ id }) => id === args.text_font_id)) throw Error(FONT_ERRORS.missing);
	const inputNames = relativeNames(args.input);
	const input = inputNames.join("/");
	const explicitOutput = args.output ? relativeNames(args.output).join("/") : undefined;
	const overlay = args.overlay ? relativeNames(args.overlay).join("/") : undefined;
	const { action } = args;
	const inspect = action === "info" || action === "metadata";
	const framesOnly = action === "frames";
	const extension = explicitOutput ? outputFormat(explicitOutput.split("/").at(-1)!) : undefined;
	if (explicitOutput && !framesOnly && !extension) throw Error("Use a supported raster filename extension for output");
	if (extension && args.format && extension !== args.format)
		throw Error("Output extension does not match the selected format");
	if (action === "spritesheet_to_gif" && explicitOutput && extension !== "gif")
		throw Error("Spritesheet output must use a .gif extension");
	await files.assertCurrent();
	const fullInput = await files.path(input);
	const source = await files.read(fullInput);
	const detected = signature(source);
	if (action === "svg_render" && detected !== "svg") throw Error("SVG rasterisation requires SVG input");
	const format =
		action === "spritesheet_to_gif" ? "gif" : (args.format ?? extension ?? (detected === "svg" ? "png" : detected));
	const output =
		explicitOutput ?? defaultOutput(inputNames, action, framesOnly ? undefined : format === "jpeg" ? "jpg" : format);
	const target = inspect ? undefined : await files.path(output);
	if (target && !framesOnly) await files.checkTarget(target, args.overwrite ?? false);
	const layer = overlay ? await files.read(await files.path(overlay)) : undefined;
	const overlayType = layer ? signature(layer) : undefined;
	if (fonts.length && detected !== "svg" && overlayType !== "svg" && args.text_font_id === undefined)
		throw Error("Declare workspace fonts only for SVG input or a selected text fontId");
	const loadedFonts = await readWorkspaceFonts(files, fonts, 2 * MAX_INPUT - source.length - (layer?.length ?? 0));
	const { input: _i, output: _o, overlay: _l, overwrite: _r, fonts: _f, ...operation }: ImageProcessParams = args;
	await files.assertCurrent();
	const result = await run(
		{
			action: "process",
			input: detected,
			format,
			operation: operation as Operation,
			...(overlayType ? { overlay: overlayType } : {}),
			...(loadedFonts.descriptions.length ? { fonts: loadedFonts.descriptions } : {}),
		},
		source,
		layer,
		files.ctx.abortSignal,
		loadedFonts.parts,
	);
	await files.assertCurrent();
	if (inspect) {
		const m = result.info;
		if (!m) throw Error("Image codec did not return inspection metadata");
		return {
			kind: "inspection",
			action,
			input,
			format: detected,
			pages: result.frames,
			bytes: source.length,
			metadata: {
				width: result.width,
				height: result.height,
				channels: Number(m.channels),
				hasAlpha: m.hasAlpha === true,
				space: String(m.space),
				density: Number(m.density),
				orientation: Number(m.orientation),
				depth: Number(m.depth),
				hasProfile: m.hasProfile === true,
				isProgressive: m.isProgressive === true,
				icc: typeof m.icc === "string" ? m.icc : null,
				exif: typeof m.exif === "string" ? m.exif : null,
				xmp: typeof m.xmp === "string" ? m.xmp : null,
				...(typeof m.chromaSubsampling === "string" ? { chromaSubsampling: m.chromaSubsampling } : {}),
			},
		};
	}
	if (framesOnly) {
		if (result.frames === 1 && !result.images) return { kind: "frames", action, input, frameCount: 1 };
		if (
			result.images?.length !== result.frames ||
			!result.images.every((image) => detectRasterFormat(Buffer.from(image)) === "png")
		) {
			throw Error("Image codec returned invalid frame data");
		}
		await files.publish(target!, result.images, true, false);
		return { kind: "frames", action, input, outputDir: output, frameCount: result.frames };
	}
	if (!result.bytes || detectRasterFormat(Buffer.from(result.bytes)) !== format)
		throw Error("Image codec returned invalid output");
	await files.publish(
		target!,
		[result.bytes],
		false,
		args.overwrite ?? false,
		target === fullInput ? source : undefined,
	);
	return {
		kind: "image",
		action,
		input,
		output,
		format,
		mimeType: `image/${format}`,
		width: result.width,
		height: result.height,
		frames: result.frames,
		bytes: result.bytes.length,
		originalSize: source.length,
		savings: Math.max(0, source.length - result.bytes.length),
		...(Array.isArray(result.info?.delay) ? { delay: result.info.delay } : {}),
		...(typeof result.info?.loop === "number" ? { loop: result.info.loop } : {}),
	};
}
