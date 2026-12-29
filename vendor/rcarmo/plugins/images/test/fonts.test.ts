import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { unpackFonts } from "../codec/font-input.ts";
import { BUNDLED_FAMILIES, FONT_FAMILIES, type FontKind, type FontSelection, MAX_FONT } from "../codec/font-types.ts";
import { codecRunner, magickRunner } from "../run-codec.ts";

const plugin = fileURLToPath(new URL("../", import.meta.url));
const processImage = codecRunner(plugin);
const magick = magickRunner(plugin);
const canvas = { width: 184, height: 74, color: "#ffffff" };
const base = { action: "magick" as const, canvas, inputs: [], sources: [] };
const svg = (family: string, weight = "400", text = "Café &amp; WWW") =>
	Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="184" height="74" font-family="${family}" font-weight="${weight}"><g><text x="8" y="40" font-size="25"><tspan>${text}</tspan></text></g></svg>`,
	);
const job = {
	action: "process" as const,
	input: "svg" as const,
	format: "png" as const,
	operation: { action: "svg_render" as const },
};
const pixels = (bytes: Uint8Array) => PNG.sync.read(Buffer.from(bytes)).data;
const ink = (bytes: Uint8Array) => pixels(bytes).filter((value, i) => i % 4 === 3 && value > 64).length;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fixtureList = [
	{ id: "sans", family: "Image Fixture Sans", name: "workspace-sans.ttf", kind: "ttf" },
	{ id: "cff", family: "Image Fixture CFF", name: "workspace-cff.otf", kind: "otf" },
] as const;
async function fixtures() {
	return Promise.all(
		fixtureList.map(async ({ id, family, name, kind }) => {
			const bytes = await readFile(new URL(`./fixtures/fonts/${name}`, import.meta.url));
			return { family, bytes, descriptor: { id, kind, length: bytes.length } };
		}),
	);
}

it("ships the pinned static Niphra instances without runtime conversion", async () => {
	for (const [file, pin] of Object.entries({
		"NiphraSans-Regular.ttf": "aedb233fdead9940aa5398b54a135c4f88b46f0bb43d3dafd32ec0198ffa05a6",
		"NiphraSans-Bold.ttf": "d410971a163bcf98a1b691b7f100584d7ed4347ea4b80714e4d2448890e25a3e",
		"NiphraSerif-Regular.ttf": "5335df84c003605cc21cd43fdcd6e2b87ee6e2fdd02935079fbfbc71db03feb6",
		"NiphraSerif-Bold.ttf": "0a68ea4dd4f64f302d34a4ef7c6076ee791dd821dbfb73985476c290888cb43c",
		"NiphraMono-Regular.ttf": "f800a944d5650da0ef9e79dc980eca936077bb21e87f3da385e4f34c6676289f",
		"NiphraMono-Bold.ttf": "2ecc24d91bf2ee7457b94d7955a41bf0727f8681f5eec7917fc445cfeee2b64d",
	}))
		assert.equal(hash(await readFile(new URL(`../vendor/fonts/${file}`, import.meta.url))), pin, file);
});

it(
	"selects and metrics-tests every static bundled family and both weights in Magick and resvg",
	{ timeout: 90_000 },
	async () => {
		const svgDigests = new Set<string>(),
			magickDigests = new Set<string>();
		for (const family of FONT_FAMILIES) {
			for (const weight of ["regular", "bold"] as const) {
				const selection = { family, weight } satisfies FontSelection;
				const draw = await magick(
					{
						...base,
						format: "png",
						steps: [
							{ op: "image.annotate", args: { ...selection, text: "Café & WWW", x: 8, y: 40, size: 25 } },
							{ op: "drawables.fontTypeMetrics", args: { ...selection, text: "Café & WWW", size: 25 } },
						],
					},
					[],
					undefined,
				);
				assert.ok(
					pixels(draw.bytes!).some((value, index) => index % 4 !== 3 && value < 60),
					`${family}/${weight}`,
				);
				const { textWidth, textHeight } = draw.measurements?.[0]?.value as {
					textWidth: number;
					textHeight: number;
				};
				assert.ok(textWidth > 35 && textHeight > 15 && textHeight <= 4 * 25 + 4, `${family}/${weight}`);
				magickDigests.add(hash(pixels(draw.bytes!)));
				const rendered = await processImage(
					job,
					svg(BUNDLED_FAMILIES[family].name, weight === "bold" ? "700" : "400"),
					undefined,
					undefined,
				);
				assert.ok(ink(rendered.bytes!) > 150, `${family}/${weight}`);
				svgDigests.add(hash(pixels(rendered.bytes!)));
			}
		}
		assert.equal(magickDigests.size, 8, "every native face must draw distinct pixels");
		assert.equal(svgDigests.size, 8, "every SVG face must draw distinct pixels");
	},
);

it("fits all bundled Pi Roam fonts within Polaroid caption preflight", { timeout: 20_000 }, async () => {
	for (const family of ["niphra-sans", "niphra-serif", "niphra-mono"] as const) {
		const image = await magick(
			{
				...base,
				canvas: { ...canvas, color: "#114466" },
				format: "png",
				steps: [{ op: "image.polaroid", args: { family, weight: "bold", caption: "Café & tea", size: 20 } }],
			},
			[],
			undefined,
		);
		assert.ok(image.width > canvas.width && image.height > canvas.height, family);
	}
});

it(
	"renders actual declared TTF and CFF OTF faces in metrics, native drawing, SVG and the text recipe",
	{ timeout: 50_000 },
	async () => {
		const widths: number[] = [],
			svgDigests: string[] = [];
		for (const { family, bytes, descriptor } of await fixtures()) {
			const fonts = [descriptor];
			const result = await magick(
				{
					...base,
					fonts,
					format: "png",
					steps: [
						{
							op: "image.draw",
							args: {
								commands: [
									{ op: "font", fontId: descriptor.id },
									{ op: "fontPointSize", size: 24 },
									{ op: "text", text: "HH", x: 8, y: 32 },
								],
							},
						},
						{ op: "drawables.fontTypeMetrics", args: { text: "HH", size: 24, fontId: descriptor.id } },
					],
				},
				[bytes],
				undefined,
			);
			assert.ok(pixels(result.bytes!).some((value, i) => i % 4 !== 3 && value < 40));
			widths.push((result.measurements?.[0]?.value as { textWidth: number }).textWidth);
			const rendered = await processImage({ ...job, fonts }, svg(family, "400", "HH"), undefined, undefined, [
				bytes,
			]);
			assert.ok(ink(rendered.bytes!) > 100);
			svgDigests.push(hash(pixels(rendered.bytes!)));
			const labelled = await processImage(
				{
					action: "process",
					input: "png",
					format: "png",
					fonts,
					operation: {
						action: "text",
						text: "HH",
						text_font_id: descriptor.id,
						text_color: "#000000",
						text_size: 16,
					},
				},
				result.bytes!,
				undefined,
				undefined,
				[bytes],
			);
			assert.notEqual(hash(pixels(labelled.bytes!)), hash(pixels(result.bytes!)));
		}
		assert.ok(widths[1]! > widths[0]! * 1.4, `native widths should reflect actual fixture metrics: ${widths}`);
		assert.equal(new Set(svgDigests).size, 2);
	},
);

it(
	"refuses unsupported SFNT data, duplicate faces, missing references, SVG fallback and unsupported glyphs",
	{ timeout: 50_000 },
	async () => {
		const { family, bytes, descriptor } = (await fixtures())[0]!;
		assert.throws(() => unpackFonts([descriptor], bytes.subarray(0, -1)), /byte budget/);
		assert.throws(() => unpackFonts([{ ...descriptor, length: MAX_FONT + 1 }], bytes), /byte budget/);
		assert.throws(() => unpackFonts([descriptor, descriptor], Buffer.concat([bytes, bytes])), /distinct/);
		assert.throws(() => unpackFonts([{ ...descriptor, kind: "otf" satisfies FontKind }], bytes), /static workspace/);
		assert.throws(
			() => unpackFonts([descriptor, { ...descriptor, id: "second" }], Buffer.concat([bytes, bytes])),
			/conflict/,
		);
		const font = {
			...base,
			fonts: [descriptor],
			steps: [{ op: "drawables.fontTypeMetrics" as const, args: { fontId: descriptor.id, text: "A" } }],
		};
		await assert.rejects(magick(font, [bytes], undefined), /does not cover this text/);
		const { fonts: _fonts, ...next } = font;
		await assert.rejects(magick(next, [], undefined), /not declared/);
		await assert.rejects(magick(font, [Buffer.alloc(bytes.length)], undefined), /static workspace/);
		for (const invalid of [
			svg(family, "700", "H"),
			svg(family.toLowerCase(), "400", "H"),
			svg(`${family}, Inter`, "400", "H"),
			svg(family, "400", "A"),
		]) {
			await assert.rejects(
				processImage({ ...job, fonts: [descriptor] }, invalid, undefined, undefined, [bytes]),
				/exact weight and style|does not cover this text/,
			);
		}
		await assert.rejects(
			processImage(
				{ ...job, fonts: [descriptor] },
				Buffer.from(
					`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><defs><text id="label">H</text></defs><use href="#label" font-family="${family}"/></svg>`,
				),
				undefined,
				undefined,
				[bytes],
			),
			/SVG workspace fonts/,
		);
	},
);
