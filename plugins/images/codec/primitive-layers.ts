import {
	Channels,
	ColorProfile,
	ColorSpace,
	ColorTransformMode,
	CompositeOperator,
	ConvolveMatrix,
	DistortMethod,
	DistortSettings,
	EvaluateOperator,
	Gravity,
	type IImageProfile,
	type IMagickImage,
	Kernel,
	KmeansSettings,
	MagickColor,
	MagickColorMatrix,
	MagickGeometry,
	MorphologyMethod,
	MorphologySettings,
	PixelInterpolateMethod,
	Point,
} from "@imagemagick/magick-wasm";
import { layerArtifact, layerLabels } from "../magick/layers.ts";
import type { Args } from "../magick/spec.ts";
import { n, type PrimitiveContext, type PrimitiveHandlers, s } from "./primitives-api.ts";

function active(ctx: PrimitiveContext) {
	const image = ctx.image();
	ctx.checkExtent(image.width, image.height);
	return image;
}
function auxiliary(ctx: PrimitiveContext, args: Args) {
	const image = ctx.source(s(args, "source"));
	ctx.checkExtent(image.width, image.height);
	return image;
}
function rgb(image: IMagickImage) {
	if (image.colorSpace !== ColorSpace.sRGB && image.colorSpace !== ColorSpace.RGB)
		throw Error("Image primitive requires an RGB frame");
}
function sameSize(left: IMagickImage, right: IMagickImage) {
	if (left.width !== right.width || left.height !== right.height)
		throw Error("Image primitive source dimensions must match the active frame");
}
function checkWork(image: IMagickImage, factor: number, max: number) {
	if (image.width * image.height * factor > max) throw Error("Image primitive exceeds its work budget");
}
function compose(args: Args) {
	switch (s(args, "compose")) {
		case "multiply":
			return CompositeOperator.Multiply;
		case "screen":
			return CompositeOperator.Screen;
		default:
			return CompositeOperator.SrcOver;
	}
}
function gravity(args: Args) {
	switch (s(args, "gravity")) {
		case "northwest":
			return Gravity.Northwest;
		case "southeast":
			return Gravity.Southeast;
		default:
			return Gravity.Center;
	}
}
function channel(args: Args) {
	switch (s(args, "channel")) {
		case "red":
			return Channels.Red;
		case "green":
			return Channels.Green;
		case "blue":
			return Channels.Blue;
		default:
			return Channels.RGB;
	}
}
function metadata(value: string | null): Args {
	for (const label of layerLabels) if (value === label) return { present: true, value: label };
	return { present: false };
}
const ICC = "icc";
const MAX_ICC_BYTES = 1024 * 1024;
function profileSummary(profile: IImageProfile | null) {
	return { present: profile !== null, bytes: profile?.data.byteLength ?? 0 };
}

// Only matrix/shaper RGB monitor profiles may enter a transform or be imported from
// an auxiliary raster. Check header, bounded tag table, and the colour-bearing tag
// shapes before creating the binding profile. These are not general ICC parsers.
function checkedIcc(profile: IImageProfile | null) {
	const invalid = () => Error("Image primitive requires a bounded RGB matrix/shaper ICC profile");
	if (!profile || profile.name !== ICC || profile.data.byteLength < 132 || profile.data.byteLength > MAX_ICC_BYTES)
		throw invalid();
	const bytes = profile.data;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (offset: number) =>
		String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
	const count = view.getUint32(128);
	const end = 132 + count * 12;
	if (
		view.getUint32(0) !== bytes.byteLength ||
		tag(36) !== "acsp" ||
		tag(12) !== "mntr" ||
		tag(16) !== "RGB " ||
		tag(20) !== "XYZ " ||
		(bytes[8] !== 2 && bytes[8] !== 4) ||
		count < 7 ||
		count > 32 ||
		end > bytes.byteLength
	)
		throw invalid();
	const mandatory = new Set(["wtpt", "rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC"]);
	const seen = new Set<string>();
	const ranges: [number, number][] = [];
	const colorTags: { name: string; start: number; length: number }[] = [];
	for (let i = 132; i < end; i += 12) {
		const name = tag(i);
		const start = view.getUint32(i + 4),
			length = view.getUint32(i + 8);
		const stop = start + length;
		if (start % 4 !== 0 || start < end || length < 8 || stop > bytes.byteLength || seen.has(name)) throw invalid();
		for (const [lo, hi] of ranges) if (start < hi && stop > lo && (start !== lo || stop !== hi)) throw invalid();
		seen.add(name);
		ranges.push([start, stop]);
		const type = tag(start);
		switch (name) {
			case "wtpt":
			case "rXYZ":
			case "gXYZ":
			case "bXYZ":
			case "bkpt":
			case "lumi":
				if (type !== "XYZ " || length !== 20) throw invalid();
				break;
			case "rTRC":
			case "gTRC":
			case "bTRC": {
				if (length < 12) throw invalid();
				if (type === "curv") {
					const points = view.getUint32(start + 8);
					if (points > 4096 || length !== 12 + points * 2) throw invalid();
				} else if (type === "para") {
					const params = [1, 3, 4, 5, 7][view.getUint16(start + 8)];
					if (!params || length !== 12 + params * 4) throw invalid();
				} else throw invalid();
				break;
			}
			case "chad":
				if (type !== "sf32" || length !== 44) throw invalid();
				break;
			case "desc":
			case "cprt":
				// Do not forward text tags into another image or parse their payload.
				if (length > 4096 || (type !== "desc" && type !== "text" && type !== "mluc")) throw invalid();
				continue;
			default:
				throw invalid();
		}
		mandatory.delete(name);
		colorTags.push({ name, start, length });
	}
	if (mandatory.size !== 0 || view.getUint32(64) > 3) throw invalid();
	// Repack only numeric colour tags; original text, equipment identifiers,
	// creator ID, and bytes in gaps are not written into the destination.
	const aligned = (length: number) => 4 * Math.ceil(length / 4);
	const starts = new Map<number, number>();
	let size = 132 + 12 * colorTags.length;
	for (const { start, length } of colorTags) {
		if (!starts.has(start)) {
			starts.set(start, size);
			size += aligned(length);
		}
	}
	const clean = new Uint8Array(size);
	const out = new DataView(clean.buffer);
	out.setUint32(0, size);
	clean.set(bytes.subarray(8, 24), 8); // version, class, device space, PCS
	out.setUint16(24, 2000); // fixed creation date
	out.setUint16(26, 1);
	out.setUint16(28, 1);
	clean.set(bytes.subarray(36, 40), 36); // acsp
	clean.set(bytes.subarray(64, 80), 64); // intent and PCS illuminant
	out.setUint32(128, colorTags.length);
	for (const [i, { name, start, length }] of colorTags.entries()) {
		const entry = 132 + i * 12;
		const offset = starts.get(start)!;
		for (let j = 0; j < 4; j++) clean[entry + j] = name.charCodeAt(j);
		out.setUint32(entry + 4, offset);
		out.setUint32(entry + 8, length);
		clean.set(bytes.subarray(start, start + length), offset);
		out.setUint32(offset + 4, 0); // ICC tag reserved bytes
		if (tag(start) === "para") out.setUint16(offset + 10, 0);
	}
	return new ColorProfile(clean);
}

export const layerHandlers: PrimitiveHandlers = {
	"image.clut": (ctx, args) => {
		const image = active(ctx),
			lookup = auxiliary(ctx, args);
		rgb(image);
		rgb(lookup);
		if (lookup.height !== 1 || lookup.width < 2 || lookup.width > 256)
			throw Error("Image primitive lookup must be a horizontal 2–256 pixel strip");
		image.clut(lookup, PixelInterpolateMethod.Bilinear, Channels.RGB);
		return null;
	},
	"image.colorDecisionList": (ctx, args) => {
		const image = active(ctx);
		rgb(image);
		const [r, g, b] = args.gain as number[];
		// The binding's string goes directly to ColorDecisionListImage's XML parser.
		// Only validated finite numbers are inserted into this fixed document.
		image.colorDecisionList(
			`<ColorCorrectionCollection><ColorCorrection><SOPNode><Slope>${r} ${g} ${b}</Slope><Offset>0 0 0</Offset><Power>1 1 1</Power></SOPNode><SATNode><Saturation>1</Saturation></SATNode></ColorCorrection></ColorCorrectionCollection>`,
		);
		return null;
	},
	"image.colorMatrix": (ctx, args) => {
		const image = active(ctx);
		rgb(image);
		image.colorMatrix(new MagickColorMatrix(3, args.coefficients as number[]));
		return null;
	},
	"image.composite": (ctx, args) => {
		const image = active(ctx),
			layer = auxiliary(ctx, args);
		image.composite(layer, compose(args), new Point(n(args, "x"), n(args, "y")));
		return null;
	},
	"image.compositeGravity": (ctx, args) => {
		const image = active(ctx),
			layer = auxiliary(ctx, args);
		image.compositeGravity(layer, gravity(args), compose(args));
		return null;
	},
	"image.convolve": (ctx, args) => {
		const image = active(ctx);
		checkWork(image, 9, 36_000_000);
		const weights = s(args, "preset") === "sharpen" ? [0, -1, 0, -1, 5, -1, 0, -1, 0] : Array(9).fill(1 / 9);
		image.convolve(new ConvolveMatrix(3, weights));
		return null;
	},
	"image.distort": (ctx, args) => {
		const image = active(ctx);
		checkWork(image, 1, 4_000_000);
		const settings = new DistortSettings(DistortMethod.ScaleRotateTranslate);
		settings.bestFit = false;
		settings.scale = 1;
		settings.viewport = new MagickGeometry(0, 0, image.width, image.height);
		image.resetPage();
		image.distort(settings, [n(args, "degrees")]);
		image.resetPage();
		return null;
	},
	"image.evaluate": (ctx, args) => {
		const image = active(ctx);
		rgb(image);
		image.evaluate(channel(args), EvaluateOperator.Multiply, n(args, "multiplier"));
		return null;
	},
	"image.floodFill": (ctx, args) => {
		const image = active(ctx),
			x = n(args, "x"),
			y = n(args, "y");
		if (x >= image.width || y >= image.height) throw Error("Image primitive seed is outside the active frame");
		const color = new MagickColor(s(args, "color"));
		if (args.target !== undefined) image.floodFill(color, x, y, new MagickColor(s(args, "target")));
		else image.floodFill(color, x, y);
		return null;
	},
	"image.fx": (ctx, args) => {
		const image = active(ctx);
		rgb(image);
		checkWork(image, 1, 1_000_000);
		image.fx(s(args, "preset") === "square" ? "u*u" : "1-u", Channels.RGB);
		return null;
	},
	"image.haldClut": (ctx, args) => {
		const image = active(ctx),
			lookup = auxiliary(ctx, args);
		rgb(image);
		rgb(lookup);
		checkWork(image, 1, 4_000_000);
		if (lookup.height !== lookup.width || ![8, 27, 64, 125, 216, 343, 512].includes(lookup.width))
			throw Error("Image primitive lookup must be a square Hald of level 2–8");
		image.haldClut(lookup, Channels.RGB);
		return null;
	},
	"image.inverseFloodFill": (ctx, args) => {
		const image = active(ctx),
			x = n(args, "x"),
			y = n(args, "y");
		if (x >= image.width || y >= image.height) throw Error("Image primitive seed is outside the active frame");
		image.inverseFloodFill(new MagickColor(s(args, "color")), x, y, new MagickColor(s(args, "target")));
		return null;
	},
	"image.kmeans": (ctx, args) => {
		const image = active(ctx);
		rgb(image);
		const seeds = (args.seeds as string[]).map((seed) => seed.toLowerCase());
		if (new Set(seeds).size !== seeds.length) throw Error("Image primitive k-means requires distinct RGB seeds");
		const settings = new KmeansSettings();
		settings.numberColors = seeds.length;
		settings.maxIterations = n(args, "iterations");
		settings.tolerance = 0.0001;
		settings.seedColors = seeds.join(";");
		checkWork(image, seeds.length * settings.maxIterations, 32_000_000);
		image.kmeans(settings);
		return null;
	},
	"image.morphology": (ctx, args) => {
		const image = active(ctx);
		rgb(image);
		const method = s(args, "method") === "erode" ? MorphologyMethod.Erode : MorphologyMethod.Dilate;
		const settings = new MorphologySettings(method, Kernel.Diamond, "1");
		settings.channels = Channels.RGB;
		settings.iterations = n(args, "iterations");
		checkWork(image, 9 * settings.iterations, 36_000_000);
		image.morphology(settings);
		return null;
	},
	"image.orderedDither": (ctx) => {
		const image = active(ctx);
		rgb(image);
		image.orderedDither("checks", Channels.RGB);
		return null;
	},
	"image.removeArtifact": ({ image }) => {
		image().removeArtifact(layerArtifact);
		return null;
	},
	"image.removeAttribute": ({ image }, args) => {
		image().removeAttribute(s(args, "name"));
		return null;
	},
	"image.removeProfile": ({ image }) => {
		image().removeProfile(ICC);
		return null;
	},
	"image.setArtifact": ({ image }, args) => {
		image().setArtifact(layerArtifact, s(args, "value"));
		return null;
	},
	"image.setAttribute": ({ image }, args) => {
		image().setAttribute(s(args, "name"), s(args, "value"));
		return null;
	},
	"image.setProfile": (ctx, args) => {
		const image = active(ctx);
		if (image.colorSpace !== ColorSpace.sRGB || image.hasProfile(ICC) || image.hasProfile("icm"))
			throw Error("Image primitive requires an unprofiled sRGB frame");
		image.setProfile(checkedIcc(auxiliary(ctx, args).getProfile(ICC)));
		return null;
	},
	"image.setWriteMask": (ctx, args) => {
		const image = active(ctx),
			mask = auxiliary(ctx, args);
		sameSize(image, mask);
		image.setWriteMask(mask);
		return null;
	},
	"image.stegano": (ctx, args) => {
		const image = active(ctx),
			mark = auxiliary(ctx, args);
		const pixels = mark.width * mark.height;
		if (pixels > 65_536 || 4 * pixels > image.width * image.height)
			throw Error("Image primitive watermark exceeds its pixel budget");
		image.stegano(mark);
		return null;
	},
	"image.stereo": (ctx, args) => {
		const image = active(ctx),
			right = auxiliary(ctx, args);
		sameSize(image, right);
		rgb(image);
		rgb(right);
		image.stereo(right);
		return null;
	},
	"image.getArtifact": ({ image }) => metadata(image().getArtifact(layerArtifact)),
	"image.getAttribute": ({ image }, args) => metadata(image().getAttribute(s(args, "name"))),
	"image.getColorProfile": ({ image }) => profileSummary(image().getColorProfile()),
	"image.getProfile": ({ image }) => profileSummary(image().getProfile(ICC)),
	"image.hasProfile": ({ image }) => image().hasProfile(ICC),
	"image.clone": (ctx) => {
		active(ctx).clone((copy) => ctx.replaceImage(copy));
		return null;
	},
	"image.cloneArea": (ctx, args) => {
		const image = active(ctx),
			x = n(args, "x"),
			y = n(args, "y"),
			width = n(args, "width"),
			height = n(args, "height");
		ctx.checkExtent(width, height);
		if (x + width > image.width || y + height > image.height)
			throw Error("Image primitive area is outside the active frame");
		image.cloneArea(new MagickGeometry(x, y, width, height), (copy) => {
			// Unlike clone(), cloneArea() constructs the callback image without _use()
			// in the pinned binding. It must be disposed here even if copying fails.
			try {
				copy.resetPage();
				ctx.replaceImage(copy);
			} finally {
				copy.dispose();
			}
		});
		return null;
	},
	"image.cropToTiles": (ctx, args) => {
		const image = active(ctx),
			width = n(args, "width"),
			height = n(args, "height");
		const tiles = Math.ceil(image.width / width) * Math.ceil(image.height / height);
		ctx.checkExtent(Math.min(image.width, width), Math.min(image.height, height), tiles);
		image.clone((copy) => {
			copy.resetPage();
			// The geometry overload emits WxH. The numeric overload emits WxH+0+0,
			// which means a single crop to the pinned native implementation.
			copy.cropToTiles(new MagickGeometry(width, height), (images) => {
				// _createFromImages() in the pinned binding does not dispose its list.
				try {
					for (const tile of images) tile.resetPage();
					ctx.replaceCollection(images);
				} finally {
					images.dispose();
				}
			});
		});
		return null;
	},
	"image.getWriteMask": (ctx) => {
		active(ctx).getWriteMask((mask) => {
			if (!mask) throw Error("Image primitive requires an existing write mask");
			ctx.replaceImage(mask);
		});
		return null;
	},
	"image.integral": (ctx) => {
		active(ctx).integral((integral) => {
			if (!integral) throw Error("Image primitive could not compute an integral image");
			ctx.replaceImage(integral);
		});
		return null;
	},
	"image.separate": (ctx) => {
		const image = active(ctx);
		rgb(image);
		ctx.checkExtent(image.width, image.height, 3);
		image.separate(Channels.RGB, (frames) => {
			try {
				ctx.replaceCollection(frames);
			} finally {
				frames.dispose();
			}
		});
		return null;
	},
	"image.uniqueColors": (ctx) => {
		const image = active(ctx);
		ctx.checkExtent(image.width * image.height, 1);
		image.uniqueColors((palette) => ctx.replaceImage(palette));
		return null;
	},
	"image.transformColorSpace": (ctx, args) => {
		const image = active(ctx);
		if (image.colorSpace !== ColorSpace.sRGB) throw Error("Image primitive requires an sRGB frame");
		checkedIcc(image.getProfile(ICC));
		const target = checkedIcc(auxiliary(ctx, args).getProfile(ICC));
		if (!image.transformColorSpace(target, ColorTransformMode.Quantum))
			throw Error("Image primitive could not convert the ICC profile");
		return null;
	},
};
