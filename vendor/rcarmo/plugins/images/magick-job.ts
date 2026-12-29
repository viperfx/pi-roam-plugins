import {
	arr,
	bool,
	int,
	lit,
	map,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { formats, MAX_EDGE, MAX_FRAMES, MAX_INPUT, MAX_OUTPUT } from "./codec/limits.ts";
import { detectRasterFormat } from "./codec/raster-format.ts";
import type { ByteSource, MagickJob } from "./codec/types.ts";
import { drawingFontSelections } from "./magick/drawing.ts";
import { checkSteps, MAX_SEQUENCE, MAX_SOURCES, MAX_STEPS, type Step } from "./magick/registry.ts";
import type { Value } from "./magick/spec.ts";
import { color, validate } from "./magick/spec.ts";
import { outputFormat, signature } from "./process.ts";
import type { RunMagick } from "./run-codec.ts";
import { relativeNames, type SessionFiles } from "./session-files.ts";
import { FontDeclarations, readWorkspaceFonts, workspaceFonts } from "./workspace-fonts.ts";

export const MAGICK_TOOL = "rcarmo__images__tools__magick";
const path = str({ min: 1, max: 4096 });
const edge = int({ min: 1, max: MAX_EDGE });
const op = str({ min: 1, max: 80 });
const frameCount = int({ min: 1, max: MAX_FRAMES });
const steps = arr(obj({ op, args: opt(map(unknown())) }), { min: 1, max: MAX_STEPS });
export const MagickInput = obj({
	input: opt(union([path, arr(path, { min: 1, max: MAX_SEQUENCE })])),
	canvas: opt(
		obj({ width: edge, height: edge, color: str({ pattern: "^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$(?![\\s\\S])" }) }),
	),
	sources: opt(
		arr(obj({ id: str({ min: 1, max: 32, pattern: "^[A-Za-z][A-Za-z0-9_]*$(?![\\s\\S])" }), path }), {
			max: MAX_SOURCES,
		}),
	),
	steps,
	fonts: FontDeclarations,
	frame: opt(int({ min: 0, max: MAX_FRAMES - 1 })),
	output: opt(path),
	format: opt(oneOf(...formats)),
	quality: opt(int({ min: 1, max: 100 })),
	overwrite: opt(bool()),
});
export type MagickInput = Static<typeof MagickInput>;
const readings = arr(obj({ step: int({ min: 1, max: MAX_STEPS }), op, value: unknown() as Schema<Value> }), {
	max: MAX_STEPS,
});
export const MagickResult = union([
	obj({ ok: lit(true), kind: lit("inspection"), width: edge, height: edge, frames: frameCount, results: readings }),
	obj({
		ok: lit(true),
		kind: oneOf("image", "collection"),
		output: path,
		format: oneOf(...formats),
		width: edge,
		height: edge,
		frames: frameCount,
		bytes: int({ min: 1, max: MAX_OUTPUT }),
		results: readings,
	}),
	obj({ ok: lit(false), code: oneOf("invalid", "codec", "workspace"), message: str({ min: 1, max: 256 }) }),
]);
export type MagickResult = Static<typeof MagickResult>;

export function validateJob(args: MagickInput) {
	if (!!args.canvas === !!args.input) throw Error("Specify either workspace input or a generated canvas");
	if (args.canvas) validate(color, args.canvas.color, "canvas color");
	const output = args.output ? relativeNames(args.output).join("/") : undefined;
	if (!output && (args.format !== undefined || args.quality !== undefined || args.overwrite !== undefined)) {
		throw Error("format, quality and overwrite require an output file");
	}
	const format = output ? outputFormat(output.split("/").at(-1)!) : undefined;
	if (output && (!format || (args.format && args.format !== format)))
		throw Error("Choose a supported raster output extension matching format");
	const input = (Array.isArray(args.input) ? args.input : args.input ? [args.input] : []).map((name) =>
		relativeNames(name).join("/"),
	);
	const sources = (args.sources ?? []).map(({ id, path }) => ({ id, path: relativeNames(path).join("/") }));
	const fonts = workspaceFonts(args.fonts);
	const steps = checkSteps(
		args.steps as Step[],
		sources.map(({ id }) => id),
		!!output,
		format,
		new Set(fonts.map(({ id }) => id)),
	);
	return { input, output, format, sources, fonts, steps };
}

export async function magickImage(args: MagickInput, files: SessionFiles, run: RunMagick): Promise<MagickResult> {
	let prepared: ReturnType<typeof validateJob>;
	try {
		prepared = validateJob(args);
	} catch (error) {
		return failed("invalid", error);
	}
	const { input, output, format, sources, fonts, steps } = prepared;
	const parts: Buffer[] = [];
	let target: string | undefined;
	let original: Buffer | undefined;
	let total = 0;
	const read = async (path: string): Promise<ByteSource> => {
		const bytes = await files.read(path);
		total += bytes.length;
		if (total > 2 * MAX_INPUT) throw Error("Pipeline inputs exceed the combined 32 MiB limit");
		if (target === path) original = bytes;
		parts.push(bytes);
		return { type: signature(bytes), length: bytes.length };
	};
	const job: MagickJob = {
		action: "magick",
		inputs: [],
		sources: [],
		steps,
		...(args.canvas ? { canvas: args.canvas } : {}),
		...(format ? { format } : {}),
		...(args.quality === undefined ? {} : { quality: args.quality }),
		...(args.frame === undefined ? {} : { frame: args.frame }),
	};
	try {
		await files.assertCurrent();
		if (output) {
			target = await files.path(output);
			await files.checkTarget(target, args.overwrite ?? false);
		}
		for (const path of input) job.inputs.push(await read(await files.path(path)));
		for (const source of sources) job.sources.push({ id: source.id, ...(await read(await files.path(source.path))) });
		if (
			fonts.length &&
			![...job.inputs, ...job.sources].some(({ type }) => type === "svg") &&
			!steps.some(({ op, args }) => drawingFontSelections(op, args).some(({ fontId }) => fontId !== undefined))
		)
			throw Error("Declare workspace fonts only for SVG input or a selected drawing fontId");
		const loadedFonts = await readWorkspaceFonts(files, fonts, 2 * MAX_INPUT - total);
		if (loadedFonts.descriptions.length) job.fonts = loadedFonts.descriptions;
		parts.push(...loadedFonts.parts);
		await files.assertCurrent();
	} catch (error) {
		return failed("workspace", error);
	}
	let result: Awaited<ReturnType<RunMagick>>;
	try {
		result = await run(job, parts, files.ctx.abortSignal);
	} catch (error) {
		return failed("codec", error);
	}
	try {
		await files.assertCurrent();
		const { width, height, frames, measurements = [], bytes } = result;
		if (!target || !output || !format)
			return { ok: true, kind: "inspection", width, height, frames, results: measurements };
		if (!bytes || detectRasterFormat(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) !== format)
			throw Error("Image codec returned invalid output");
		await files.publish(target, [bytes], false, args.overwrite ?? false, original);
		return {
			ok: true,
			kind: frames > 1 ? "collection" : "image",
			output,
			format,
			width,
			height,
			frames,
			bytes: bytes.length,
			results: measurements,
		};
	} catch (error) {
		return failed("workspace", error);
	}
}

function failed(code: "invalid" | "codec" | "workspace", error: unknown): MagickResult {
	return {
		ok: false,
		code,
		message:
			error instanceof Error && !("code" in error)
				? error.message.slice(0, 256)
				: "Image job could not be completed",
	};
}
