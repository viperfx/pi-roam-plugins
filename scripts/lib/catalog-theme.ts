import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Pi Roam's primitive font tokens. The UI uses Sans, while prose keeps Serif.
export const CATALOG_FONTS = {
	serif: '"Niphra Serif", "Niphra Serif Fallback", Georgia, serif',
	sans: '"Niphra Sans", "Helvetica Neue", Arial, sans-serif',
	mono: '"Niphra Mono", "SFMono-Regular", ui-monospace, Menlo, Monaco, Consolas, monospace',
	pixel: '"DepartureMono", "Niphra Mono", ui-monospace, monospace',
} as const;

export const NIPHRA_ROOT = dirname(fileURLToPath(import.meta.resolve("@earendil-works/elanor-fonts/niphra-serif.css")));

/** Publish the original WOFF2 files and OFL notices from the pinned Pi Roam font package. */
export function publishCatalogFonts(assets: string): string {
	const { version } = JSON.parse(readFileSync(join(NIPHRA_ROOT, "package.json"), "utf8")) as { version: string };
	const folder = `fonts/niphra-${version}`;
	const out = join(assets, folder);
	mkdirSync(out, { recursive: true });
	cpSync(join(NIPHRA_ROOT, "files"), join(out, "files"), {
		recursive: true,
		filter: (src) =>
			src === join(NIPHRA_ROOT, "files") || /[/\\](?:Niphra[^/\\]+|DepartureMono-Regular)\.woff2$/u.test(src),
	});
	cpSync(join(NIPHRA_ROOT, "licenses"), join(out, "licenses"), {
		recursive: true,
		filter: (src) =>
			src === join(NIPHRA_ROOT, "licenses") || /[/\\](?:niphra-[^/\\]+|departure-mono)\.txt$/u.test(src),
	});
	return ["niphra-serif", "niphra-sans", "niphra-mono", "departure-mono"]
		.map((family) =>
			readFileSync(join(NIPHRA_ROOT, `${family}.css`), "utf8").replaceAll(
				"url('./files/",
				`url('./${folder}/files/`,
			),
		)
		.join("\n");
}

/**
 * Catalogue site palette, audited with APCA Lc (see `apca.ts` and
 * `catalog-contrast.test.ts`, issue #296). Text roles target Lc 75 for body
 * and secondary copy (`fg`, `muted`, link hover), Lc 60 for small labels
 * (`subtle`) and badge/chip text, and Lc 24+ for meaningful non-text
 * (`borderStrong`, `linkRule`). `border` is a decorative hairline. These
 * palette targets do not establish WCAG conformance.
 *
 * The dark values are deliberately lighter than the previous palette:
 * the previous dark `muted` (#a8a8a2, WCAG 7.6:1 on the page background) is
 * only Lc 54, and `subtle` (#7e7e78, WCAG 4.4:1) only Lc 33. Badge text
 * colours are lightness-adjusted derivatives of the Pi Mosaic cell colours
 * (which stay unchanged for icons); badge backgrounds keep the cell colour
 * at 13–15% over the card or page, depending on placement.
 */
export const CATALOG_COLOURS = {
	light: {
		bg: "#fcfcfa",
		surface: "#f4f4f0",
		card: "#ffffff",
		border: "#e3e3de",
		borderStrong: "#c5c5bd",
		fg: "#171716",
		muted: "#575752",
		subtle: "#767670",
		linkRule: "#b8c7d4",
		linkHover: "#296482",
		peleNode: "#f6f6f2",
		peleCluster: "#eaeae3",
		badge: {
			coral: "#b85751",
			blue: "#32799e",
			yellow: "#a0721c",
			cyan: "#37818a",
			green: "#327553",
			violet: "#7a69b0",
			claw: "#c14635",
		},
	},
	dark: {
		bg: "#161615",
		surface: "#1d1d1c",
		card: "#20201f",
		border: "#3d3d3a",
		borderStrong: "#72726e",
		fg: "#f2f2ee",
		muted: "#cfcfcb",
		subtle: "#b5b5b1",
		linkRule: "#607280",
		linkHover: "#a2d9dd",
		peleNode: "#292927",
		peleCluster: "#131312",
		badge: {
			coral: "#f3a9a3",
			blue: "#91c1d8",
			yellow: "#f1be58",
			cyan: "#83ccd2",
			green: "#8cc9a7",
			violet: "#c0b6e2",
			claw: "#efa89d",
		},
	},
} as const;
