import {
	type IMagickImage,
	type IMagickImageCollection,
	Magick,
	MagickColor,
	MagickFormat,
	MagickGeometry,
	MagickImage,
	MagickImageCollection,
	MagickReadSettings,
} from "@imagemagick/magick-wasm";
import { byId, checkSteps, MAX_SEQUENCE, MAX_SOURCES } from "../magick/registry.ts";
import { type PrimitiveId, type Value, validate } from "../magick/spec.ts";
import type { WorkspaceFace } from "./font-input.ts";
import { formats, MAX_EDGE, MAX_FRAMES, MAX_INPUT, MAX_OUTPUT, MAX_PIXELS, type RasterFormat } from "./limits.ts";
import { magickFontResolver } from "./magick-runtime.ts";
import { collectionHandlers } from "./primitive-collection.ts";
import { colourHandlers } from "./primitive-colour.ts";
import { compressionHandlers } from "./primitive-compression.ts";
import { drawingHandlers } from "./primitive-drawing.ts";
import { filtersHandlers } from "./primitive-filters.ts";
import { geometryHandlers } from "./primitive-geometry.ts";
import { layerHandlers } from "./primitive-layers.ts";
import { measureHandlers } from "./primitive-measure.ts";
import { pixelsHandlers } from "./primitive-pixels.ts";
import type { PrimitiveContext, PrimitiveHandler } from "./primitives-api.ts";
import { rasterFormats } from "./raster-edit.ts";
import { detectRasterFormat } from "./raster-format.ts";
import { svgRaster } from "./svg.ts";
import type { ByteSource, MagickJob, RasterCodecResult } from "./types.ts";

const handlers = new Map<string, PrimitiveHandler>();
for (const family of [
	geometryHandlers,
	measureHandlers,
	pixelsHandlers,
	colourHandlers,
	filtersHandlers,
	compressionHandlers,
	collectionHandlers,
	layerHandlers,
	drawingHandlers,
])
	for (const [id, handler] of Object.entries(family)) {
		if (!handler || handlers.has(id) || !byId.has(id)) throw Error("Invalid image primitive handler");
		handlers.set(id, handler);
	}
if (handlers.size !== byId.size) throw Error("Missing image primitive handler");

function checkExtent(width: number, height: number, frames = 1): number {
	if (
		!Number.isSafeInteger(width) ||
		!Number.isSafeInteger(height) ||
		!Number.isSafeInteger(frames) ||
		width < 1 ||
		height < 1 ||
		width > MAX_EDGE ||
		height > MAX_EDGE ||
		frames < 1 ||
		frames > MAX_FRAMES ||
		width * height * frames > MAX_PIXELS
	) {
		throw Error("Image operation exceeds the pixel budget");
	}
	return width * height * frames;
}
function footprint(image: IMagickImage) {
	return checkExtent(
		Math.max(image.width, image.baseWidth, image.page.width),
		Math.max(image.height, image.baseHeight, image.page.height),
	);
}
function measure(images: readonly IMagickImage[]) {
	if (!images.length || images.length > MAX_FRAMES) throw Error("Image frames exceed the pixel budget");
	const area = images.reduce((total, image) => total + footprint(image), 0);
	if (area > MAX_PIXELS) throw Error("Image frames exceed the pixel budget");
	return area;
}

async function decode(data: Buffer, format: ByteSource["type"], first = false, fonts: readonly WorkspaceFace[] = []) {
	const bytes = format === "svg" ? await svgRaster(data, undefined, undefined, undefined, fonts) : data;
	const selected = format === "svg" ? "png" : format;
	if (detectRasterFormat(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) !== selected)
		throw Error("Image bytes do not match the selected format");
	const collection = MagickImageCollection.create();
	try {
		const settings = new MagickReadSettings({ format: rasterFormats[selected], ...(first ? { frameCount: 1 } : {}) });
		collection.ping(bytes, settings);
		measure(collection);
		if (collection.length === 1) {
			collection.pop()?.dispose();
			const image = MagickImage.create();
			collection.push(image);
			let warned = false;
			image.onWarning = () => {
				warned = true;
			};
			image.read(bytes, settings);
			if (warned) throw Error("Raster decoder reported a warning");
			delete image.onWarning;
		} else collection.read(bytes, settings);
		measure(collection);
		return collection;
	} catch (error) {
		collection.dispose();
		throw error;
	}
}

function encode(bytes: Uint8Array) {
	if (bytes.length > MAX_OUTPUT) throw Error("Encoded image exceeds the output budget");
	return new Uint8Array(bytes);
}

// The ABI has no owned clone. Materialise callback results before they expire, and preserve frame control values.
function copyImage(original: IMagickImage) {
	footprint(original);
	const image = MagickImage.create(
		original.write(MagickFormat.Png, encode),
		new MagickReadSettings({ format: MagickFormat.Png }),
	);
	try {
		const { x, y, width, height } = original.page;
		image.page = new MagickGeometry(x, y, width, height);
		image.animationDelay = original.animationDelay;
		image.animationIterations = original.animationIterations;
		image.animationTicksPerSecond = original.animationTicksPerSecond;
		image.gifDisposeMethod = original.gifDisposeMethod;
		return image;
	} catch (error) {
		image.dispose();
		throw error;
	}
}

function collectionFormat(format: RasterFormat) {
	return format === "gif" || format === "webp" || format === "tiff";
}

export async function runMagick(
	job: MagickJob,
	buffer: Buffer,
	fonts: readonly WorkspaceFace[] = [],
): Promise<RasterCodecResult> {
	if (
		!Array.isArray(job.inputs) ||
		job.inputs.length > MAX_SEQUENCE ||
		!Array.isArray(job.sources) ||
		job.sources.length > MAX_SOURCES ||
		(job.inputs.length === 0) !== !!job.canvas ||
		(job.format !== undefined && !formats.includes(job.format)) ||
		(job.quality !== undefined &&
			(!Number.isInteger(job.quality) || job.quality < 1 || job.quality > 100 || !job.format)) ||
		(job.frame !== undefined && (!Number.isInteger(job.frame) || job.frame < 0 || job.frame >= MAX_FRAMES))
	)
		throw Error("Invalid image pipeline envelope");
	Magick.setRandomSeed(0x7069726f);
	const steps = checkSteps(
		job.steps,
		job.sources.map(({ id }) => id),
		!!job.format,
		job.format,
		new Set(fonts.map(({ id }) => id)),
	);
	let offset = 0;
	const segments = [...job.inputs, ...job.sources].map(({ type, length }) => {
		if (
			!Number.isInteger(length) ||
			length < 1 ||
			length > MAX_INPUT ||
			offset + length > buffer.length ||
			(type !== "svg" && !formats.includes(type))
		)
			throw Error("Invalid image input envelope");
		const bytes = buffer.subarray(offset, offset + length);
		offset += length;
		return bytes;
	});
	if (offset !== buffer.length) throw Error("Unexpected image input bytes");
	let sequence: IMagickImageCollection = MagickImageCollection.create();
	const auxiliary = new Map<string, IMagickImageCollection>();
	let auxiliaryPixels = 0;
	let cursor = job.frame ?? 0;
	let pending: IMagickImageCollection | undefined;
	let useReplacementCollection = false;
	function active() {
		const image = sequence[cursor];
		if (!image) throw Error("The requested frame is unavailable");
		return image;
	}
	const request: PrimitiveContext = {
		image: active,
		collection: () => sequence,
		font: magickFontResolver(fonts),
		source: (id) => {
			const image = auxiliary.get(id)?.[0];
			if (!image) throw Error("The auxiliary image is unavailable");
			return image;
		},
		replaceImage: (image) => {
			if (pending) throw Error("Multiple image replacements in one step");
			pending = MagickImageCollection.create();
			pending.push(copyImage(image));
		},
		replaceCollection: (images) => {
			if (pending) throw Error("Multiple image replacements in one step");
			pending = MagickImageCollection.create();
			useReplacementCollection = true;
			let area = 0;
			for (const image of images) {
				area += footprint(image);
				if (area + auxiliaryPixels > MAX_PIXELS || pending.length >= MAX_FRAMES)
					throw Error("Image operation exceeds the pixel budget");
				pending.push(copyImage(image));
			}
			measure(pending);
		},
		checkExtent,
	};
	try {
		if (job.canvas) {
			checkExtent(job.canvas.width, job.canvas.height);
			if (
				typeof job.canvas.color !== "string" ||
				!/^#[a-fA-F0-9]{6}(?:[a-fA-F0-9]{2})?$(?![\s\S])/.test(job.canvas.color)
			)
				throw Error("Invalid canvas colour");
			sequence.push(MagickImage.create(new MagickColor(job.canvas.color), job.canvas.width, job.canvas.height));
		}
		for (const [i, source] of job.inputs.entries()) {
			const decoded = await decode(segments[i]!, source.type, false, fonts);
			try {
				if (sequence.length + decoded.length > MAX_FRAMES) throw Error("Image frames exceed the pixel budget");
				sequence.push(...decoded.splice(0));
				measure(sequence);
			} finally {
				decoded.dispose();
			}
		}
		const baseline = measure(sequence);
		for (const [i, source] of job.sources.entries()) {
			const decoded = await decode(segments[job.inputs.length + i]!, source.type, true, fonts);
			auxiliary.set(source.id, decoded);
			auxiliaryPixels += measure(decoded);
			if (baseline + auxiliaryPixels > MAX_PIXELS)
				throw Error("Images and auxiliary sources exceed the pixel budget");
		}
		if (job.frame !== undefined) active();
		let totalWork = baseline + auxiliaryPixels;
		const measurements: { step: number; op: PrimitiveId; value: Value }[] = [];
		let resultSize = 0;
		for (const [i, step] of steps.entries()) {
			const descriptor = byId.get(step.op)!;
			const handler = handlers.get(step.op)!;
			useReplacementCollection = descriptor.id.startsWith("collection.");
			const value = handler(request, step.args);
			validate(descriptor.result, value, "primitive result");
			if (pending) {
				if (useReplacementCollection) {
					sequence.dispose();
					sequence = pending;
					cursor = 0;
				} else {
					const replacement = pending.shift();
					if (!replacement) throw Error("Primitive produced no image");
					active().dispose();
					sequence[cursor] = replacement;
					pending.dispose();
				}
				pending = undefined;
			}
			const after = measure(sequence) + auxiliaryPixels;
			totalWork += after;
			if (after > MAX_PIXELS || totalWork > 6 * MAX_PIXELS)
				throw Error("Image pipeline exceeds the aggregate work budget");
			if (value !== null || descriptor.effect === "inspect") {
				const item = { step: i + 1, op: step.op, value };
				resultSize += Buffer.byteLength(JSON.stringify(item));
				if (resultSize > 45 * 1024) throw Error("Image pipeline measurements exceed the result budget");
				measurements.push(item);
			}
		}
		const result = cursor < sequence.length ? active() : sequence[0]!;
		const format = job.format;
		if (!format) return { width: result.width, height: result.height, frames: sequence.length, measurements };
		const multi = sequence.length > 1 && collectionFormat(format);
		if (sequence.length > 1 && !multi && job.frame === undefined)
			throw Error("Choose a frame explicitly or use GIF, WebP or TIFF output");
		if (job.quality !== undefined) {
			if (multi) for (const image of sequence) image.quality = job.quality;
			else result.quality = job.quality;
		}
		const output = multi
			? sequence.write(rasterFormats[format], encode)
			: result.write(rasterFormats[format], encode);
		const first = multi ? sequence[0]! : result;
		return {
			width: first.width,
			height: first.height,
			frames: multi ? sequence.length : 1,
			bytes: output,
			measurements,
		};
	} finally {
		pending?.dispose();
		sequence.dispose();
		for (const collection of auxiliary.values()) collection.dispose();
	}
}
