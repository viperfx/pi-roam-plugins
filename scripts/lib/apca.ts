/**
 * APCA (Accessible Perceptual Contrast Algorithm) lightness contrast, Lc.
 *
 * Implements the APCA 0.1.9 constants from the reference implementation
 * (https://github.com/Myndex/apca-w3, `src/apca-w3.js`): sRGB coefficients
 * raised to the 2.4 main TRC, soft black clamp, polarity-specific exponents
 * and offsets, and the low-contrast clip. Lc is signed: positive for dark
 * text on a light background, negative for light text on dark. Reference
 * anchors: black on white is Lc 106.0, white on black is Lc -107.9.
 *
 * The catalogue tests use APCA as a palette design target (issue #296),
 * alongside WCAG 2.x ratios for specific pairs. Neither is a page-level
 * conformance check.
 */

const MAIN_TRC = 2.4;
const SR_CO = 0.2126729;
const SG_CO = 0.7151522;
const SB_CO = 0.072175;
const NORM_BG = 0.56;
const NORM_TXT = 0.57;
const REV_TXT = 0.62;
const REV_BG = 0.65;
const BLK_THRS = 0.022;
// biome-ignore lint/suspicious/noApproximativeNumericConstant: published APCA 0.1.9 constant, not an approximation of sqrt(2)
const BLK_CLMP = 1.414;
const SCALE_BOW = 1.14;
const SCALE_WOB = 1.14;
const LO_BOW_OFFSET = 0.027;
const LO_WOB_OFFSET = 0.027;
const DELTA_Y_MIN = 0.0005;
const LO_CLIP = 0.1;

export interface Rgb {
	r: number;
	g: number;
	b: number;
}

/** Parse `#rgb` or `#rrggbb` into 0-255 channels. Throws on anything else. */
export function parseHexColour(hex: string): Rgb {
	const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/iu.exec(hex.trim());
	if (!match) throw new Error(`not a hex colour: ${hex}`);
	const digits = match[1].length === 3 ? [...match[1]].map((d) => d + d).join("") : match[1];
	return {
		r: Number.parseInt(digits.slice(0, 2), 16),
		g: Number.parseInt(digits.slice(2, 4), 16),
		b: Number.parseInt(digits.slice(4, 6), 16),
	};
}

function toHex({ r, g, b }: Rgb): string {
	const channel = (value: number) =>
		Math.round(Math.min(255, Math.max(0, value)))
			.toString(16)
			.padStart(2, "0");
	return `#${channel(r)}${channel(g)}${channel(b)}`;
}

/** APCA screen luminance Y (with the soft black clamp applied). */
export function apcaY(hex: string): number {
	const { r, g, b } = parseHexColour(hex);
	let y = SR_CO * (r / 255) ** MAIN_TRC + SG_CO * (g / 255) ** MAIN_TRC + SB_CO * (b / 255) ** MAIN_TRC;
	if (y < BLK_THRS) y += (BLK_THRS - y) ** BLK_CLMP;
	return y;
}

/** Signed APCA Lc for `text` on `background` (both hex colours). */
export function apcaLc(text: string, background: string): number {
	const txtY = apcaY(text);
	const bgY = apcaY(background);
	if (Math.abs(bgY - txtY) < DELTA_Y_MIN) return 0;
	if (bgY > txtY) {
		const sapc = (bgY ** NORM_BG - txtY ** NORM_TXT) * SCALE_BOW;
		return sapc < LO_CLIP ? 0 : (sapc - LO_BOW_OFFSET) * 100;
	}
	const sapc = (bgY ** REV_BG - txtY ** REV_TXT) * SCALE_WOB;
	return sapc > -LO_CLIP ? 0 : (sapc + LO_WOB_OFFSET) * 100;
}

/** WCAG 2.x relative-luminance contrast ratio for a foreground/background pair. */
export function wcagRatio(foreground: string, background: string): number {
	const luminance = (hex: string) => {
		const { r, g, b } = parseHexColour(hex);
		const linear = [r, g, b].map((channel) => {
			const srgb = channel / 255;
			return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
	};
	const [hi, lo] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
	return (hi + 0.05) / (lo + 0.05);
}

/**
 * The colour CSS `color-mix(in srgb, <colour> <percent>%, transparent)`
 * produces over an opaque background, as a hex colour.
 */
export function mixOver(colour: string, percent: number, background: string): string {
	const fg = parseHexColour(colour);
	const bg = parseHexColour(background);
	const t = percent / 100;
	return toHex({
		r: fg.r * t + bg.r * (1 - t),
		g: fg.g * t + bg.g * (1 - t),
		b: fg.b * t + bg.b * (1 - t),
	});
}
