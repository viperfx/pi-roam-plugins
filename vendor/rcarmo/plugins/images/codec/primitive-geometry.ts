import {
	DrawableAffine,
	FilterType,
	Gravity,
	MagickColor,
	MagickColors,
	MagickGeometry,
	Percentage,
	PixelInterpolateMethod,
} from "@imagemagick/magick-wasm";
import { b, n, type PrimitiveHandlers, s } from "./primitives-api.ts";

const filters = {
	Point: FilterType.Point,
	Box: FilterType.Box,
	Triangle: FilterType.Triangle,
	Mitchell: FilterType.Mitchell,
	Lanczos: FilterType.Lanczos,
} as const;
const gravities = {
	Center: Gravity.Center,
	North: Gravity.North,
	South: Gravity.South,
	East: Gravity.East,
	West: Gravity.West,
	NorthEast: Gravity.Northeast,
	NorthWest: Gravity.Northwest,
	SouthEast: Gravity.Southeast,
	SouthWest: Gravity.Southwest,
} as const;

export const geometryHandlers: PrimitiveHandlers = {
	"image.autoOrient": ({ image }) => {
		image().autoOrient();
		return null;
	},
	"image.flip": ({ image }) => {
		image().flip();
		return null;
	},
	"image.flop": ({ image }) => {
		image().flop();
		return null;
	},
	"image.transpose": ({ image, checkExtent }) => {
		const frame = image();
		checkExtent(frame.height, frame.width);
		frame.transpose();
		return null;
	},
	"image.transverse": ({ image, checkExtent }) => {
		const frame = image();
		checkExtent(frame.height, frame.width);
		frame.transverse();
		return null;
	},
	"image.rotate": ({ image, checkExtent }, args) => {
		const frame = image(),
			angle = n(args, "degrees"),
			radians = ((angle % 180) * Math.PI) / 180;
		const c = Math.abs(Math.cos(radians)),
			s = Math.abs(Math.sin(radians));
		checkExtent(
			Math.max(1, Math.ceil(frame.width * c + frame.height * s)),
			Math.max(1, Math.ceil(frame.width * s + frame.height * c)),
		);
		frame.backgroundColor = MagickColors.Transparent;
		frame.rotate(angle);
		frame.resetPage();
		return null;
	},
	"image.crop": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			y = n(args, "y"),
			w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		if (x + w > frame.width || y + h > frame.height) throw Error("Crop is outside the active frame");
		frame.crop(new MagickGeometry(x, y, w, h));
		frame.resetPage();
		return null;
	},
	"image.resize": ({ image, checkExtent }, args) => {
		const w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		const geometry = new MagickGeometry(w, h);
		const filter = filters[s(args, "filter") as keyof typeof filters];
		if (filter) image().resize(geometry, filter);
		else image().resize(geometry);
		return null;
	},
	"image.resetPage": ({ image }) => {
		image().resetPage();
		return null;
	},
	"image.trim": ({ image }) => {
		image().trim();
		return null;
	},
	"image.strip": ({ image }) => {
		image().strip();
		return null;
	},
	"image.adaptiveResize": ({ image, checkExtent }, args) => {
		const w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		image().adaptiveResize(new MagickGeometry(w, h));
		return null;
	},
	"image.affineTransform": ({ image, checkExtent }, args) => {
		const frame = image(),
			a = n(args, "scaleX"),
			d = n(args, "scaleY"),
			c = n(args, "shearX"),
			b = n(args, "shearY");
		if (Math.abs(a * d - b * c) <= 1e-8) throw Error("Affine matrix must be invertible");
		const tx = n(args, "translateX"),
			ty = n(args, "translateY");
		const aw = a * frame.width,
			cw = c * frame.height,
			bw = b * frame.width,
			dw = d * frame.height;
		const w = Math.ceil(Math.abs(aw) + Math.abs(cw)),
			h = Math.ceil(Math.abs(bw) + Math.abs(dw));
		checkExtent(w, h);
		const signed = (value: number) => (value < 0 ? `${value}` : `+${value}`);
		const x = Math.floor(Math.min(0, aw) + Math.min(0, cw) + tx),
			y = Math.floor(Math.min(0, bw) + Math.min(0, dw) + ty);
		frame.backgroundColor = MagickColors.Transparent;
		frame.setArtifact("distort:viewport", `${w}x${h}${signed(x)}${signed(y)}`);
		try {
			frame.affineTransform(new DrawableAffine(a, d, c, b, tx, ty));
		} finally {
			frame.removeArtifact("distort:viewport");
		}
		frame.resetPage();
		return null;
	},
	"image.border": ({ image, checkExtent }, args) => {
		const frame = image(),
			w = n(args, "width"),
			h = n(args, "height");
		checkExtent(frame.width + 2 * w, frame.height + 2 * h);
		if (args.color) frame.borderColor = new MagickColor(s(args, "color"));
		frame.border(w, h);
		return null;
	},
	"image.chop": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			y = n(args, "y"),
			w = n(args, "width"),
			h = n(args, "height");
		if (x + w > frame.width || y + h > frame.height) throw Error("Chop is outside the active frame");
		checkExtent(frame.width - w, frame.height - h);
		frame.chop(new MagickGeometry(x, y, w, h));
		return null;
	},
	"image.chopHorizontal": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			w = n(args, "width");
		if (x + w > frame.width) throw Error("Chop is outside the active frame");
		checkExtent(frame.width - w, frame.height);
		frame.chopHorizontal(x, w);
		return null;
	},
	"image.chopVertical": ({ image, checkExtent }, args) => {
		const frame = image(),
			y = n(args, "y"),
			h = n(args, "height");
		if (y + h > frame.height) throw Error("Chop is outside the active frame");
		checkExtent(frame.width, frame.height - h);
		frame.chopVertical(y, h);
		return null;
	},
	"image.deskew": ({ image, checkExtent }, args) => {
		const frame = image(),
			largest = frame.width + frame.height + 4;
		checkExtent(largest, largest);
		const angle = frame.deskew(new Percentage(n(args, "threshold", 40)), b(args, "autoCrop"));
		return { angle };
	},
	"image.extent": ({ image, checkExtent }, args) => {
		const w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		image().extent(
			new MagickGeometry(w, h),
			gravities[s(args, "gravity", "Center") as keyof typeof gravities],
			new MagickColor(s(args, "color", "#00000000")),
		);
		return null;
	},
	"image.frame": ({ image, checkExtent }, args) => {
		const frame = image(),
			w = n(args, "width"),
			h = n(args, "height"),
			i = n(args, "innerBevel"),
			o = n(args, "outerBevel");
		if (i + o > Math.min(w, h)) throw Error("The bevels must fit inside the frame padding");
		checkExtent(frame.width + 2 * w, frame.height + 2 * h);
		frame.frame(w, h, i, o);
		return null;
	},
	"image.liquidRescale": ({ image, checkExtent }, args) => {
		const frame = image(),
			w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		if (Math.min(w, h, frame.width, frame.height) < 3 || Math.max(w * h, frame.width * frame.height) > 1_000_000)
			throw Error("Seam carving exceeds the work bounds");
		frame.liquidRescale(w, h);
		return null;
	},
	"image.magnify": ({ image, checkExtent }) => {
		const frame = image();
		checkExtent(frame.width * 2, frame.height * 2);
		frame.magnify();
		return null;
	},
	"image.minify": ({ image }) => {
		image().minify();
		return null;
	},
	"image.resample": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			y = n(args, "y");
		// Use a conservative lower bound on starting density and the original size at zero metadata density.
		checkExtent(
			Math.max(1, Math.ceil((frame.width * x) / (frame.density.x || 72)) + 1),
			Math.max(1, Math.ceil((frame.height * y) / (frame.density.y || 72)) + 1),
		);
		const filter = filters[s(args, "filter") as keyof typeof filters];
		if (filter) frame.resample(x, y, filter);
		else frame.resample(x, y);
		return null;
	},
	"image.roll": ({ image }, args) => {
		image().roll(n(args, "x"), n(args, "y"));
		return null;
	},
	"image.sample": ({ image, checkExtent }, args) => {
		const w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		image().sample(w, h);
		return null;
	},
	"image.scale": ({ image, checkExtent }, args) => {
		const w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		image().scale(w, h);
		return null;
	},
	"image.shave": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "horizontal"),
			y = n(args, "vertical");
		checkExtent(frame.width - 2 * x, frame.height - 2 * y);
		frame.shave(x, y);
		return null;
	},
	"image.shear": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			y = n(args, "y");
		const w = frame.width + Math.ceil(frame.height * Math.abs(Math.tan((x * Math.PI) / 180))) + 4;
		checkExtent(w, frame.height + Math.ceil(w * Math.abs(Math.tan((y * Math.PI) / 180))) + 4);
		frame.backgroundColor = MagickColors.Transparent;
		frame.shear(x, y);
		return null;
	},
	"image.splice": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			y = n(args, "y"),
			w = n(args, "width"),
			h = n(args, "height");
		if (x > frame.width || y > frame.height) throw Error("Splice is outside the active frame");
		checkExtent(frame.width + w, frame.height + h);
		frame.splice(new MagickGeometry(x, y, w, h));
		return null;
	},
	"image.thumbnail": ({ image, checkExtent }, args) => {
		const w = n(args, "width"),
			h = n(args, "height");
		checkExtent(w, h);
		image().thumbnail(new MagickGeometry(w, h));
		return null;
	},
	"image.houghLine": ({ image }, args) => {
		const frame = image(),
			w = n(args, "width", 3),
			h = n(args, "height", 3);
		if (w % 2 !== 1 || h % 2 !== 1 || frame.width * frame.height > 262_144)
			throw Error("Hough line window or frame exceeds the work bounds");
		frame.houghLine(w, h, n(args, "threshold"));
		return null;
	},
	"image.implode": ({ image }, args) => {
		image().implode(n(args, "amount"), PixelInterpolateMethod.Bilinear);
		return null;
	},
	"image.lower": ({ image }, args) => {
		const frame = image(),
			size = n(args, "size");
		if (2 * size >= Math.min(frame.width, frame.height)) throw Error("Bevel size must fit inside the frame");
		frame.lower(size);
		return null;
	},
	"image.raise": ({ image }, args) => {
		const frame = image(),
			size = n(args, "size");
		if (2 * size >= Math.min(frame.width, frame.height)) throw Error("Bevel size must fit inside the frame");
		frame.raise(size);
		return null;
	},
	"image.removeWriteMask": ({ image }) => {
		image().removeWriteMask();
		return null;
	},
	"image.shadow": ({ image, checkExtent }, args) => {
		const frame = image(),
			x = n(args, "x"),
			y = n(args, "y"),
			sigma = n(args, "sigma");
		const pad = Math.ceil(8 * sigma) + 4;
		checkExtent(frame.width + Math.abs(x) + pad, frame.height + Math.abs(y) + pad);
		frame.shadow(x, y, sigma, new Percentage(n(args, "opacity")), new MagickColor(s(args, "color", "#000000")));
		frame.resetPage();
		return null;
	},
	"image.swirl": ({ image }, args) => {
		image().swirl(PixelInterpolateMethod.Bilinear, n(args, "degrees"));
		return null;
	},
	"image.wave": ({ image, checkExtent }, args) => {
		const frame = image(),
			amplitude = n(args, "amplitude");
		checkExtent(frame.width, frame.height + 2 * Math.ceil(amplitude) + 2);
		const previous = frame.backgroundColor;
		try {
			frame.backgroundColor = MagickColors.Transparent;
			frame.wave(PixelInterpolateMethod.Bilinear, amplitude, n(args, "length"));
			frame.resetPage();
		} finally {
			frame.backgroundColor = previous;
		}
		return null;
	},
};
