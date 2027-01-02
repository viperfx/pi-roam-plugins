import { describe, expect, test } from "bun:test";
import { DARK_ICON_THEME, LIGHT_ICON_THEME } from "./scripts/generate-icons.ts";
import { apcaLc, mixOver, wcagRatio } from "./scripts/lib/apca.ts";
import { CATALOG_COLOURS } from "./scripts/lib/catalog-theme.ts";

/**
 * APCA audit of the catalogue site palette (issue #296).
 *
 * Catalogue palette targets by role (not a WCAG conformance claim):
 * Lc 75 for body and secondary copy, Lc 60 for small labels and badge/chip
 * text, Lc 24 for meaningful non-text (strong borders, link underlines —
 * the light theme's existing level, now matched in dark). The plain
 * `border` hairline is decorative and exempt; the search focus outline uses
 * `linkHover` (Lc 75) instead of a border token.
 *
 * Pairs are the ones build.ts actually renders: body/prose `fg` and card
 * descriptions `muted` on page/surface/card, small uppercase labels and
 * metadata `subtle`, link hover, code (`fg` on `surface`), badges (badge
 * text on the cell colour mixed 13-15% over card/page), Pele diagram series
 * on card/node backgrounds, and strong borders/link rules.
 */

interface Pair {
	role: string;
	text: string;
	background: string;
	minLc: number;
}

function pairsFor(scheme: "light" | "dark"): Pair[] {
	const c = CATALOG_COLOURS[scheme];
	const cells = (scheme === "dark" ? DARK_ICON_THEME : LIGHT_ICON_THEME).cells;
	const pairs: Pair[] = [];
	const add = (role: string, text: string, backgrounds: string[], minLc: number) => {
		for (const background of backgrounds) pairs.push({ role, text, background, minLc });
	};
	add("fg body/code/headings", c.fg, [c.bg, c.surface, c.card, c.peleNode], 75);
	add("muted secondary copy", c.muted, [c.bg, c.surface, c.card], 75);
	add("subtle small labels/metadata", c.subtle, [c.bg, c.surface, c.card], 60);
	add("link hover", c.linkHover, [c.bg, c.surface, c.card], 75);
	add("border-strong (hover/active/diagram)", c.borderStrong, [c.bg, c.surface, c.card, c.peleNode], 24);
	add("link underline", c.linkRule, [c.bg, c.card], 24);
	for (const [name, badge] of Object.entries(c.badge)) {
		const cell = cells[name as keyof typeof cells];
		// Tier badges mix 14% over card or page and tags mix 13% over card.
		// Version pills use the green-specific mix tested below.
		add(`badge ${name}`, badge, [mixOver(cell, 13, c.card), mixOver(cell, 14, c.card), mixOver(cell, 14, c.bg)], 60);
		add(`pele series ${name}`, badge, [c.card, c.peleNode], 45);
	}
	return pairs;
}

describe("APCA implementation (0.1.9 reference anchors)", () => {
	test("black on white and white on black match published Lc", () => {
		expect(apcaLc("#000000", "#ffffff")).toBeCloseTo(106.0, 0);
		expect(apcaLc("#ffffff", "#000000")).toBeCloseTo(-107.9, 0);
	});

	test("mid-grey pairs match published Lc and polarity", () => {
		// APCA documentation examples: #888 on white is Lc 63, reversed -68.5.
		expect(apcaLc("#888888", "#ffffff")).toBeCloseTo(63.1, 0);
		expect(apcaLc("#ffffff", "#888888")).toBeCloseTo(-68.5, 0);
		expect(apcaLc("#808080", "#808080")).toBe(0);
	});

	test("WCAG ratio helper matches known values", () => {
		expect(wcagRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
		expect(wcagRatio("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
	});

	test("color-mix helper composites over the background", () => {
		expect(mixOver("#000000", 50, "#ffffff")).toBe("#808080");
		expect(mixOver("#ff0000", 100, "#ffffff")).toBe("#ff0000");
	});
});

describe("catalogue palette APCA audit (#296)", () => {
	for (const scheme of ["dark", "light"] as const) {
		test(`${scheme} version pill text meets the contrast target on detail pages and cards`, () => {
			const c = CATALOG_COLOURS[scheme];
			const cells = (scheme === "dark" ? DARK_ICON_THEME : LIGHT_ICON_THEME).cells;
			// The hero sits on the page canvas, not the opaque catalogue card.
			for (const surface of [c.bg, c.card]) {
				const tint = mixOver(cells.green, 15, surface);
				expect(Math.abs(apcaLc(c.badge.green, tint))).toBeGreaterThanOrEqual(60);
				expect(wcagRatio(c.badge.green, tint)).toBeGreaterThanOrEqual(4.5);
			}
		});

		test(`${scheme} theme pairs meet their Lc thresholds`, () => {
			const failures = pairsFor(scheme)
				.map((pair) => ({ ...pair, lc: apcaLc(pair.text, pair.background) }))
				.filter((pair) => Math.abs(pair.lc) < pair.minLc)
				.map(
					(pair) =>
						`${pair.role}: ${pair.text} on ${pair.background} is Lc ${pair.lc.toFixed(1)}, needs ${pair.minLc}`,
				);
			expect(failures).toEqual([]);
		});
	}
});

describe("architecture book palette", () => {
	test("Part eyebrow colours are legible on the fixed graphite plate", () => {
		for (const hue of ["coral", "green", "blue", "yellow"] as const) {
			expect(Math.abs(apcaLc(CATALOG_COLOURS.dark.badge[hue], "#161615"))).toBeGreaterThanOrEqual(60);
		}
	});
	for (const scheme of ["light", "dark"] as const) {
		test(`${scheme} section pips and summary badge text have sufficient contrast`, () => {
			const c = CATALOG_COLOURS[scheme];
			const cells = (scheme === "dark" ? DARK_ICON_THEME : LIGHT_ICON_THEME).cells;
			for (const hue of ["coral", "green", "blue", "yellow"] as const) {
				expect(Math.abs(apcaLc(c.badge[hue], c.bg))).toBeGreaterThanOrEqual(64);
			}
			for (const hue of ["coral", "blue", "yellow"] as const) {
				expect(Math.abs(apcaLc(c.badge[hue], mixOver(cells[hue], 13, c.bg)))).toBeGreaterThanOrEqual(60);
			}
		});
	}
});
