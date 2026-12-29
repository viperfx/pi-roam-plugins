// Rendering and text layout adapted from PiClaw v4.1.3 (MIT). See vendor/PROVENANCE.md.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg, type ResvgRenderOptions } from "@resvg/resvg-wasm";
import { SaxesParser } from "saxes";
import { requireGlyphs, type WorkspaceFace } from "./font-input.ts";
import {
	BUNDLED_FAMILIES,
	bundledFile,
	FONT_ERRORS,
	FONT_FAMILIES,
	FONT_WEIGHTS,
	type FontSelection,
} from "./font-types.ts";
import { MAX_EDGE, MAX_OUTPUT, MAX_PIXELS, MAX_SVG } from "./limits.ts";

const svgNamespace = "http://www.w3.org/2000/svg";
const xlink = "http://www.w3.org/1999/xlink";
const allowed = new Set(
	(
		"svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textPath " +
		"linearGradient radialGradient stop clipPath mask pattern marker title desc filter feBlend feColorMatrix " +
		"feComponentTransfer feFuncR feFuncG feFuncB feFuncA feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap " +
		"feDistantLight feDropShadow feFlood feGaussianBlur feMerge feMergeNode feMorphology feOffset fePointLight " +
		"feSpecularLighting feSpotLight feTile feTurbulence"
	).split(" "),
);
const fragment = /^#[A-Za-z_][\w.:-]{0,255}$/;

const builtinNames = new Set([
	...Object.values(BUNDLED_FAMILIES).map(({ name }) => name),
	"serif",
	"sans-serif",
	"monospace",
	"cursive",
	"fantasy",
]);
const textTags = new Set(["text", "tspan", "textPath"]);
const fontReject = () => {
	throw Error(FONT_ERRORS.svg);
};

export function validateSvg(bytes: Uint8Array, fonts: readonly WorkspaceFace[] = []): string {
	if (!bytes.length || bytes.length > MAX_SVG) throw Error("SVG exceeds the 5 MiB input limit");
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	const parser = new SaxesParser({ xmlns: true });
	let depth = 0;
	let elements = 0;
	let attributes = 0;
	let characters = 0;
	let customCharacters = 0;
	let sawUse = false,
		sawText = false;
	const faces = new Map(fonts.map((face) => [face.family, face]));
	const inherited: { family: string; weight: string; style: string; text: boolean; face?: WorkspaceFace }[] = [];
	const reject = () => {
		throw Error("SVG is outside the offline subset (no external references, stylesheets or active content)");
	};
	parser.on("doctype", reject);
	parser.on("processinginstruction", reject);
	parser.on("error", reject);
	parser.on("opentag", (tag) => {
		if (
			++elements > 12_000 ||
			++depth > 64 ||
			tag.uri !== svgNamespace ||
			!allowed.has(tag.local) ||
			(elements === 1 && tag.local !== "svg")
		)
			reject();
		const parent = inherited.at(-1);
		const state = {
			family: parent?.family ?? "Inter",
			weight: parent?.weight ?? "400",
			style: parent?.style ?? "normal",
			text: (parent?.text ?? false) || textTags.has(tag.local),
			face: undefined as WorkspaceFace | undefined,
		};
		sawUse ||= tag.local === "use";
		sawText ||= state.text;
		for (const { local, uri, value } of Object.values(tag.attributes)) {
			if (++attributes > 60_000 || value.length > 512_000) reject();
			if (uri === "http://www.w3.org/2000/xmlns/") continue;
			if (uri === "http://www.w3.org/XML/1998/namespace" && ["space", "lang"].includes(local)) continue;
			if (
				(uri && !(uri === xlink && local === "href")) ||
				/^on/i.test(local) ||
				local === "style" ||
				local === "src"
			)
				reject();
			if (local === "href" && !fragment.test(value)) reject();
			// Only local paint server, mask, gradient and filter references are accepted.
			if (/url\s*\(/i.test(value) && !/^url\(\s*#[A-Za-z_][\w.:-]{0,255}\s*\)$/.test(value)) reject();
			if (/[\\@]/.test(value)) reject();
			if (fonts.length && !uri)
				switch (local) {
					case "font-family":
						state.family = value;
						break;
					case "font-weight":
						state.weight = value;
						break;
					case "font-style":
						state.style = value;
						break;
					case "font":
					case "font-stretch":
						fontReject();
						break;
				}
		}
		if (fonts.length && state.text) {
			const weight = state.weight === "normal" ? 400 : state.weight === "bold" ? 700 : Number(state.weight);
			if (
				!/^(?:normal|bold|[1-9]00|1000)$(?![\s\S])/.test(state.weight) ||
				!["normal", "italic"].includes(state.style)
			)
				fontReject();
			const face = faces.get(state.family);
			if (
				face
					? face.weight !== weight || face.italic !== (state.style === "italic")
					: !builtinNames.has(state.family) || state.style !== "normal" || (weight !== 400 && weight !== 700)
			)
				fontReject();
			state.face = face;
		}
		inherited.push(state);
	});
	parser.on("closetag", () => {
		depth--;
		inherited.pop();
	});
	const countText = (value: string) => {
		characters += value.length;
		if (characters > 1024 * 1024) reject();
		const face = inherited.at(-1)?.face;
		if (face) {
			customCharacters += value.length;
			if (customCharacters > 8192) fontReject();
			requireGlyphs(face, value);
		}
	};
	parser.on("text", countText);
	parser.on("cdata", countText);
	parser.write(text).close();
	if (!elements) reject();
	if (fonts.length && sawText && sawUse) fontReject();
	return text;
}

type BundledOptions = ResvgRenderOptions & { font: { fontBuffers: Uint8Array[] } };
let rendererSetup: Promise<BundledOptions> | undefined;
function baseOptions(): Promise<BundledOptions> {
	rendererSetup ??= (async () => {
		const wasm = createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm");
		const [module, fontBuffers] = await Promise.all([
			readFile(wasm),
			Promise.all(
				FONT_FAMILIES.flatMap((family) =>
					FONT_WEIGHTS.map((weight) =>
						readFile(fileURLToPath(new URL(`../vendor/fonts/${bundledFile(family, weight)}`, import.meta.url))),
					),
				),
			),
		]);
		await initWasm(module);
		return {
			dpi: 96,
			font: { fontBuffers, loadSystemFonts: false, defaultFontFamily: "Inter", sansSerifFamily: "Inter" },
		};
	})();
	return rendererSetup;
}
function checkSize(width: number, height: number) {
	if (
		!Number.isSafeInteger(width * height) ||
		width < 1 ||
		height < 1 ||
		width > MAX_EDGE ||
		height > MAX_EDGE ||
		width * height > MAX_PIXELS
	) {
		throw Error("SVG raster dimensions exceed the pixel budget");
	}
}
function encode(renderer: InstanceType<typeof Resvg>) {
	if (renderer.imagesToResolve().length) throw Error("SVG external resources are unavailable");
	checkSize(renderer.width, renderer.height);
	const rendered = renderer.render();
	try {
		checkSize(rendered.width, rendered.height);
		const bytes = rendered.asPng();
		if (bytes.length > MAX_OUTPUT) throw Error("SVG raster exceeds the output budget");
		return bytes;
	} finally {
		rendered.free();
	}
}
function render(text: string, opts: ResvgRenderOptions) {
	const renderer = new Resvg(text, opts);
	try {
		return encode(renderer);
	} finally {
		renderer.free();
	}
}

export async function svgRaster(
	bytes: Uint8Array,
	width?: number,
	height?: number,
	density = 72,
	fonts: readonly WorkspaceFace[] = [],
) {
	const text = validateSvg(bytes, fonts);
	const base = await baseOptions();
	for (const face of fonts) probeSvgFace(face);
	const options = fonts.length
		? {
				...base,
				font: {
					...base.font,
					fontBuffers: [...base.font.fontBuffers, ...fonts.map(({ bytes }) => bytes)],
				},
			}
		: base;
	const layout = new Resvg(text, options);
	try {
		checkSize(layout.width, layout.height);
		const densityScale = density / 72;
		const fitScale = Math.min(width ? width / layout.width : Infinity, height ? height / layout.height : Infinity);
		const scale = Number.isFinite(fitScale) ? fitScale : densityScale;
		if (scale === 1) return encode(layout);
		checkSize(Math.max(1, Math.round(layout.width * scale)), Math.max(1, Math.round(layout.height * scale)));
		return render(text, { ...options, fitTo: { mode: "zoom", value: scale } });
	} finally {
		layout.free();
	}
}
function escapeXml(text: string) {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function externalOptions(face: WorkspaceFace): ResvgRenderOptions {
	return { dpi: 96, font: { fontBuffers: [face.bytes], loadSystemFonts: false, defaultFontFamily: face.family } };
}
function probeSvgFace(face: WorkspaceFace) {
	let layout: InstanceType<typeof Resvg> | undefined;
	try {
		layout = new Resvg(
			`<svg xmlns="${svgNamespace}" width="192" height="192"><text x="64" y="96" font-family="${face.family}" font-weight="${face.weight}"${face.italic ? ' font-style="italic"' : ""} font-size="16">${escapeXml(face.probe)}</text></svg>`,
			externalOptions(face),
		);
		const bounds = layout.getBBox();
		try {
			if (
				!bounds ||
				!Number.isFinite(bounds.width) ||
				!Number.isFinite(bounds.height) ||
				bounds.width <= 0 ||
				bounds.height <= 0
			)
				throw Error(FONT_ERRORS.parse);
		} finally {
			bounds?.free();
		}
		const rendered = layout.render();
		try {
			if (!rendered.pixels.some((value, index) => index % 4 === 3 && value > 0)) throw Error(FONT_ERRORS.parse);
		} finally {
			rendered.free();
		}
	} catch {
		throw Error(FONT_ERRORS.parse);
	} finally {
		layout?.free();
	}
}
export async function textRaster(
	text: string,
	size: number,
	color: string,
	selection: FontSelection = {},
	fonts: readonly WorkspaceFace[] = [],
) {
	if (!/^#[0-9a-f]{6}$(?![\s\S])/i.test(color)) throw Error("Text colour must be a hexadecimal RGB colour");
	const base = await baseOptions();
	const face = selection.fontId === undefined ? undefined : fonts.find(({ id }) => id === selection.fontId);
	if (selection.fontId !== undefined && !face) throw Error(FONT_ERRORS.missing);
	if (face) {
		probeSvgFace(face);
		requireGlyphs(face, text);
	}
	const family = face?.family ?? BUNDLED_FAMILIES[selection.family ?? "inter"].name;
	const weight = face?.weight ?? (selection.weight === "bold" ? 700 : 400);
	const width = face
		? 20 + Array.from(text).length * size * 4 + 8 * size
		: Math.min(MAX_EDGE, 20 + text.length * size * 2);
	const height = size * (face ? 10 : 2);
	checkSize(width, height);
	const source = `<svg xmlns="${svgNamespace}" width="${width}" height="${height}"><text x="${face ? 4 * size : 10}" y="${face ? 5 * size : size}" font-family="${family}" font-weight="${weight}"${face?.italic ? ' font-style="italic"' : ""} font-size="${size}" fill="${color}">${escapeXml(text)}</text></svg>`;
	const options = face ? externalOptions(face) : base;
	const layout = new Resvg(source, options);
	try {
		const bounds = layout.getBBox();
		if (!bounds) throw Error("Text has no glyphs available in the bundled font");
		try {
			const maxX = Math.ceil(bounds.x + bounds.width),
				maxY = Math.ceil(bounds.y + bounds.height);
			if (face && (bounds.x < 0 || bounds.y < 0 || maxX > width || maxY > height)) throw Error(FONT_ERRORS.budget);
			const right = Math.min(width, maxX);
			const bottom = Math.min(height, maxY);
			if (right < 1 || bottom < 1) throw Error("Text has empty raster bounds");
			return render(source, {
				...options,
				crop: { left: face ? Math.floor(bounds.x) : 0, top: face ? Math.floor(bounds.y) : 0, right, bottom },
			});
		} finally {
			bounds.free();
		}
	} finally {
		layout.free();
	}
}
