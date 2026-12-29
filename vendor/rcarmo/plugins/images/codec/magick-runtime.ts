// Fixed ImageMagick policy adapted from PiClaw v4.1.3 (MIT). See vendor/PROVENANCE.md.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { ConfigurationFiles, Drawables, initializeImageMagick, Magick, ResourceLimits } from "@imagemagick/magick-wasm";
import { requireGlyphs, type WorkspaceFace } from "./font-input.ts";
import { bundledFile, FONT_ERRORS, FONT_FAMILIES, FONT_WEIGHTS, type FontSelection, MAX_FONTS } from "./font-types.ts";
import { MAX_EDGE, MAX_FRAMES, MAX_JPEG_PIXELS, MAX_PIXELS } from "./limits.ts";

// A production child owns one job. Tests using the public bindings share this preparation per process.
let init: Promise<unknown> | undefined;
export function initialiseMagick(camera = false): Promise<unknown> {
	init ??= load(camera);
	return init;
}

async function load(camera: boolean) {
	const config = ConfigurationFiles.default;
	config.policy.data = `<?xml version="1.0"?><policymap>
		<policy domain="delegate" rights="none" pattern="*"/>
		<policy domain="filter" rights="none" pattern="*"/>
		<policy domain="path" rights="none" pattern="*"/>
		<policy domain="path" rights="read|write" pattern="/tmp/magick-*"/>
		${[
			...FONT_FAMILIES.flatMap((family) => FONT_WEIGHTS.map((weight) => bundledFile(family, weight))),
			...Array.from({ length: MAX_FONTS }, (_, slot) => [`User${slot}.ttf`, `User${slot}.otf`]).flat(),
		]
			.map((file) => `<policy domain="path" rights="read" pattern="/fonts/${file}"/>`)
			.join("\n")}
		<policy domain="coder" rights="none" pattern="*"/>
		<policy domain="coder" rights="read|write" pattern="{JPEG,PNG,GIF,WEBP,TIFF,AVIF,HEIC}"/>
		<policy domain="coder" rights="read" pattern="XC"/>
	</policymap>`;
	await initializeImageMagick(await readFile(new URL("../vendor/raster-codec-scalar.wasm", import.meta.url)), config);
	ResourceLimits.width = BigInt(MAX_EDGE);
	ResourceLimits.height = BigInt(MAX_EDGE);
	ResourceLimits.area = BigInt(camera ? MAX_JPEG_PIXELS : MAX_PIXELS);
	ResourceLimits.disk = 0n;
	ResourceLimits.memory = (camera ? 256n : 128n) * 1024n * 1024n;
	ResourceLimits.maxMemoryRequest = (camera ? 192n : 64n) * 1024n * 1024n;
	ResourceLimits.maxProfileSize = 5n * 1024n * 1024n;
	ResourceLimits.listLength = BigInt(MAX_FRAMES + 1);
	ResourceLimits.time = 5n;
}

const bundled = new Set<string>();
export function bundledMagickFont(selection: FontSelection = {}) {
	const name = bundledFile(selection.family, selection.weight);
	if (!bundled.has(name)) {
		Magick.addFont(name, readFileSync(new URL(`../vendor/fonts/${name}`, import.meta.url)));
		bundled.add(name);
	}
	return name;
}

export function magickFontResolver(faces: readonly WorkspaceFace[]) {
	const registered = new Set<string>();
	return (selection: FontSelection, text?: string) => {
		if (selection.fontId === undefined) return bundledMagickFont(selection);
		const face = faces.find(({ id }) => id === selection.fontId);
		if (!face) throw Error(FONT_ERRORS.missing);
		if (text !== undefined) requireGlyphs(face, text);
		if (!registered.has(face.id)) {
			try {
				Magick.addFont(face.file, face.bytes);
				const metrics = new Drawables().font(face.file).fontPointSize(16).fontTypeMetrics(face.probe, false);
				if (
					!metrics ||
					!Number.isFinite(metrics.textWidth) ||
					!Number.isFinite(metrics.textHeight) ||
					metrics.textWidth <= 0 ||
					metrics.textHeight <= 0
				)
					throw Error(FONT_ERRORS.parse);
			} catch {
				throw Error(FONT_ERRORS.parse);
			}
			registered.add(face.id);
		}
		return face.file;
	};
}
