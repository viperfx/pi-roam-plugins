// catalogue-test: preferences themes
// roam-test: server shared/test/scheme.node.ts
// roam-test: server plugins/subscriptions/test/token-bars.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { Button } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { Popover } from "@earendil-works/pi-roam/v1/web";
import { Theme } from "@earendil-works/pi-roam/v1/web/chrome";
import { waitFor } from "@testing-library/dom";
import { fixturePage } from "../../../shared/test/component.ts";
import { PalettePreference } from "../../themes/contract.ts";
import themesWeb from "../../themes/web.tsx";
import "../subscriptions.css";
import type { ModelUsageHistogram } from "../model-usage.ts";
import { ModelUsageChart } from "../model-usage-view.tsx";
import { TokenBars } from "../token-bars.tsx";
import { capture, emulateForcedColors, tap } from "./token-bars.node.ts";

const start = new Date(2026, 11, 28, 12, 0, 0).getTime();
const bars = Array.from({ length: 32 }, (_, index) => {
	const total = [0, 72_000, 3_000, 82_000, 27_000, 62_000, 43_000, 5_000, 46_000, 11_000, 68_000, 31_000][index % 12]!;
	return { total, cacheRead: Math.ceil(total * ((index % 5) / 5)) };
});
bars[0] = { total: 130_000, cacheRead: 90_000 };
bars[1] = { total: 0, cacheRead: 0 };
bars[2] = { total: 1, cacheRead: 1 };
const histogram: ModelUsageHistogram = {
	start,
	end: start + 32_000,
	bars,
	total: bars.reduce((sum, { total }) => sum + total, 0),
};

function Chart({
	data = histogram,
	initiallyOpen = true,
}: {
	data?: ModelUsageHistogram | null;
	initiallyOpen?: boolean;
}) {
	return (
		<div className="subscriptions-root" style={{ inlineSize: "min(42rem, calc(100vw - 32px))" }}>
			<ModelUsageChart
				initiallyOpen={initiallyOpen}
				usage={{
					kind: "ready",
					model: "Fixture model",
					stretch: { histogram: data, partial: false, refreshAfterMs: null },
				}}
			/>
		</div>
	);
}

const rect = (element: Element) => element.getBoundingClientRect();
const ticks = () => Array.from(document.querySelectorAll<HTMLTimeElement>(".subscriptions-model-tick time"));
const untilPaint = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

function cell(slider: HTMLInputElement, index: number, count = 32) {
	const { left, top, width, height } = rect(slider);
	return { x: left + (width * (index + 0.5)) / count, y: top + height / 2 };
}

function colourContrast(first: string, second: string): number {
	const canvas = document.createElement("canvas");
	canvas.width = canvas.height = 1;
	const ctx = canvas.getContext("2d")!;
	const brightness = (colour: string) => {
		ctx.fillStyle = colour;
		ctx.fillRect(0, 0, 1, 1);
		const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
		const linear = (channel: number) => {
			const srgb = channel / 255;
			return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
		};
		return 0.05 + 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
	};
	const a = brightness(first);
	const b = brightness(second);
	return Math.max(a, b) / Math.min(a, b);
}

function assertAxis(slider: HTMLInputElement, minTicks = 2) {
	const track = rect(slider);
	const label = slider.closest("details")?.querySelector("summary .subscription-name");
	assert.ok(label);
	const inlineStart = getComputedStyle(label).direction === "rtl" ? "right" : "left";
	assert.ok(Math.abs(rect(label)[inlineStart] - track[inlineStart]) < 0.75, "plot starts under the disclosure label");
	assert.ok(ticks().length >= minTicks);
	let previousRight = track.left;
	for (const tick of ticks()) {
		const text = rect(tick);
		assert.ok(text.left >= previousRight - 0.2 && text.right <= track.right + 0.2, "ticks fit without overlap");
		const edge = rect(tick.parentElement!).left;
		const at = Date.parse(tick.dateTime);
		assert.ok(Math.abs(edge - (track.left + (track.width * (at - start)) / (histogram.end - start))) < 0.75);
		previousRight = text.right;
	}
}

async function appearancePage(viewport = DESKTOP, colorScheme: "light" | "dark" = "light") {
	return fixturePage(
		{
			as: { person: ids.person("owner"), name: "Alex", owner: true },
			builtIns: ["things", "chrome", "commands", "preferences"],
			facets: [{ name: "rcarmo.themes", facet: themesWeb }],
			preferences: [
				[Theme, "system"],
				[PalettePreference, "default"],
			],
			viewport,
			colorScheme,
		},
		context,
	);
}

it(
	"inspects tiny and zero bins with a real mouse and keeps selection through chart resize and Pi themes",
	{ timeout: 65_000 },
	async () => {
		const page = await appearancePage();
		page.render(
			<main style={{ display: "grid", justifyContent: "center", marginTop: 140 }}>
				<Chart />
				<div className="subscriptions-foot-bars">
					<TokenBars histogram={histogram} miniature />
				</div>
				<Button>Next action</Button>
			</main>,
		);
		const { screen, user } = page;
		const slider = await screen.findByRole<HTMLInputElement>("slider", { name: /Tokens per time interval/ });
		await waitFor(() => assertAxis(slider));
		await screen.findByText("1.2M tokens recorded");
		const wideCount = ticks().length;
		const chartBox = rect(slider).toJSON();
		const first = "130,000 tokens";
		const topTip = () => screen.getByRole("tooltip");
		const tooltipWithinViewport = () => {
			const tip = rect(topTip());
			assert.ok(tip.width > 0 && tip.height > 0, "the tooltip has a visible position");
			assert.ok(tip.left >= 0 && tip.right <= innerWidth && tip.top >= 0);
			assert.equal(getComputedStyle(topTip()).visibility, "visible");
			assert.ok(
				tip.bottom <= rect(slider).top || tip.top >= rect(slider).bottom,
				"tooltip is clear of the hit area",
			);
		};
		await user.mouse.move(cell(slider, 0));
		await screen.findByText(first);
		assert.match(topTip().textContent ?? "", /12:00:00.*12:00:01/);
		assert.match(topTip().textContent ?? "", /Cache reads90,000Other tokens40,000/);
		await waitFor(tooltipWithinViewport);
		const firstTipX = rect(topTip()).left;
		await user.mouse.move(cell(slider, 1));
		await screen.findByText("0 tokens");
		await user.mouse.move(cell(slider, 2));
		await screen.findByText("1 token");
		await user.mouse.move(cell(slider, 22));
		await waitFor(() => assert.ok(rect(topTip()).left - firstTipX > 150));
		assert.deepEqual(rect(slider).toJSON(), chartBox, "showing details does not move the chart");
		slider.focus();
		assert.equal(document.activeElement === slider, true);
		await user.keyboard("{Home}{ArrowRight}");
		await screen.findByText("0 tokens");
		assert.equal(slider.value, "1");
		assert.ok(slider.matches(":focus-visible"));
		assert.match(slider.getAttribute("aria-valuetext") ?? "", /0 tokens · 0 cache reads · 0 other/);
		await user.keyboard("{Escape}");
		await waitFor(() => assert.equal(Boolean(screen.queryByRole("tooltip")), false));
		assert.equal(document.activeElement === slider, true);
		await user.keyboard("{End}{Home}");
		await screen.findByText(first);
		const paint = (selector: string) => getComputedStyle(document.querySelector(selector)!).fill;
		const chartColor = () => paint(".subscriptions-token-plot rect[data-part=cached]");
		const miniatureColor = () => paint(".subscriptions-foot-bars rect[data-part=cached]");
		const initial = chartColor();
		assert.notEqual(initial, paint(".subscriptions-token-plot rect[data-part=other]"));
		assert.equal(miniatureColor(), initial);

		for (const { name, width, scheme, palette, expectedScheme } of [
			{ name: "native-light-wide", width: 1280, scheme: "light", palette: "default", expectedScheme: "light" },
			{ name: "native-light-narrow", width: 320, scheme: "light", palette: "default", expectedScheme: "light" },
			{ name: "native-dark-narrow", width: 320, scheme: "dark", palette: "default", expectedScheme: "dark" },
			{ name: "native-dark-wide", width: 1280, scheme: "dark", palette: "default", expectedScheme: "dark" },
			{
				name: "solarized-light-wide",
				width: 1280,
				scheme: "dark",
				palette: "solarized-light",
				expectedScheme: "light",
			},
			{
				name: "solarized-light-narrow",
				width: 320,
				scheme: "dark",
				palette: "solarized-light",
				expectedScheme: "light",
			},
			{ name: "dracula-narrow", width: 320, scheme: "light", palette: "dracula", expectedScheme: "dark" },
			{ name: "dracula-wide", width: 1280, scheme: "light", palette: "dracula", expectedScheme: "dark" },
			{
				name: "everforest-light-narrow",
				width: 320,
				scheme: "dark",
				palette: "everforest-light",
				expectedScheme: "light",
			},
			{ name: "gruvbox-light-wide", width: 1280, scheme: "dark", palette: "gruvbox-light", expectedScheme: "light" },
		] as const) {
			await page.behavior.setViewport({ ...DESKTOP, width }, scheme);
			await page.behavior.setPreference(PalettePreference, palette);
			await waitFor(() => {
				assert.equal(document.documentElement.dataset.piTheme ?? "default", palette);
				assert.match(getComputedStyle(document.documentElement).colorScheme, new RegExp(`\\b${expectedScheme}\\b`));
				assert.equal(document.activeElement === slider, true);
				assert.equal(slider.value, "0");
				assert.match(topTip().textContent ?? "", /130,000 tokens/);
				tooltipWithinViewport();
				assertAxis(slider);
				if (width === 320) assert.ok(ticks().length < wideCount, "a smaller chart has fewer labels");
				else assert.equal(ticks().length, wideCount);
				assert.equal(chartColor(), miniatureColor());
				for (const surface of ["canvas", "surface"]) {
					const background = getComputedStyle(slider)
						.getPropertyValue(`--semantic-color-background-${surface}`)
						.trim();
					assert.ok(
						colourContrast(chartColor(), background) >= 3,
						`${palette} cache reads contrast on ${surface}`,
					);
					assert.ok(
						colourContrast(paint(".subscriptions-token-plot rect[data-part=other]"), background) >= 3,
						`${palette} other tokens contrast on ${surface}`,
					);
				}
				if (palette !== "default" || scheme === "dark") assert.notEqual(chartColor(), initial);
			});
			await capture(name);
		}
		await emulateForcedColors();
		await waitFor(() => {
			assert.match(chartColor(), /^url\(/, "forced colours use a pattern for cache reads");
			assert.notEqual(chartColor(), paint(".subscriptions-token-plot rect[data-part=other]"));
		});
		await capture("forced-colours");
		await user.tab();
		assert.equal(document.activeElement === screen.getByRole("button", { name: "Next action" }), true);
		await waitFor(() => assert.equal(Boolean(screen.queryByRole("tooltip")), false));
		assert.deepEqual(page.errors, []);
	},
);

it(
	"opens bin details with a phone tap and dismisses a nested tooltip before its popover",
	{ timeout: 65_000 },
	async () => {
		const page = await appearancePage(PHONE, "dark");
		page.render(
			<main style={{ padding: 16, marginTop: 75 }}>
				<Popover.Root>
					<Popover.Trigger>Open history</Popover.Trigger>
					<Popover.Portal>
						<Popover.Positioner side="bottom">
							<Popover.Popup initialFocus={false} aria-label="History preview">
								<Chart />
							</Popover.Popup>
						</Popover.Positioner>
					</Popover.Portal>
				</Popover.Root>
			</main>,
		);
		const { screen, user } = page;
		const { left, top, width, height } = rect(await screen.findByRole("button", { name: "Open history" }));
		await tap(left + width / 2, top + height / 2);
		const slider = await screen.findByRole<HTMLInputElement>("slider", { name: /Tokens per time interval/ });
		const zero = cell(slider, 1);
		await tap(zero.x, zero.y);
		await screen.findByText("0 tokens");
		assert.equal(slider.value, "1");
		assert.equal(document.activeElement === slider, true);
		await capture("phone-detail");
		const tiny = cell(slider, 2);
		await tap(tiny.x, tiny.y);
		await screen.findByText("1 token");
		assert.equal(slider.value, "2");
		await user.keyboard("{Escape}");
		await waitFor(() => assert.equal(Boolean(screen.queryByRole("tooltip")), false));
		assert.ok(screen.getByRole("dialog", { name: "History preview" }));
		assert.equal(document.activeElement === slider, true);
		await user.keyboard("{Escape}");
		await waitFor(() => assert.equal(Boolean(screen.queryByRole("dialog", { name: "History preview" })), false));
		assert.equal(document.activeElement === screen.getByRole("button", { name: "Open history" }), true);

		page.render(<Chart data={{ start, end: start, bars: [bars[0]!], total: bars[0]!.total }} />);
		const sole = await screen.findByRole<HTMLInputElement>("slider");
		await untilPaint();
		assert.equal(ticks().length, 1);
		assert.match(sole.getAttribute("aria-valuetext") ?? "", /130,000 tokens/);
		page.render(<Chart data={null} />);
		await screen.findByText(/No session tokens recorded/);
		assert.equal(Boolean(screen.queryByRole("slider")), false);
		assert.deepEqual(page.errors, []);
	},
);

it("keeps the generic disclosure readable and keyboard-operable in an RTL rail", async () => {
	const page = await appearancePage(PHONE, "dark");
	const { screen, user } = page;
	document.documentElement.dir = "rtl";
	const model = "VeryLongModelIdentifierWithoutBreaks";
	const render = (usage: Parameters<typeof ModelUsageChart>[0]["usage"]) => {
		page.render(
			<div
				className="subscriptions-root subscriptions-rail-pane"
				style={{ inlineSize: "clamp(170px, 42vw, 36rem)" }}
			>
				<ModelUsageChart initiallyOpen={false} usage={usage} />
			</div>,
		);
	};
	render({ kind: "loading", model });
	const summary = (await screen.findByText("Checking session token usage…")).closest("summary")!;
	const graph = summary.closest("details")!;
	const chevron = summary.querySelector(".subscription-chevron")!;
	const rotation = () => new DOMMatrixReadOnly(getComputedStyle(chevron).transform);
	const assertStatus = (expected: string) => {
		assert.equal(graph.open, false);
		assert.equal(summary.querySelector("[data-subscriptions-model-status]")?.textContent, expected);
		assert.equal(Boolean(screen.queryByRole("slider")), false);
		const words = document.createRange();
		words.selectNodeContents(summary.querySelector("[data-subscriptions-model-status]")!);
		const bounds = rect(summary);
		for (const line of words.getClientRects()) {
			assert.ok(line.left >= bounds.left - 1 && line.right <= bounds.right + 1, "status fits in summary");
		}
	};
	assertStatus("Checking session token usage…");
	assert.ok(rotation().a < -0.99, "the closed chevron points inline-end in RTL");
	summary.focus();
	render({ kind: "unavailable", model });
	await waitFor(() => assertStatus("Session token usage unavailable."));
	const partial = { histogram, partial: true, refreshAfterMs: null };
	render({ kind: "ready", model, stretch: { ...partial, histogram: null } });
	await waitFor(() => assertStatus("No observed session tokens in the available history."));
	render({ kind: "ready", model, stretch: partial });
	await waitFor(() => assertStatus("At least 1.2M tokens recorded"));

	for (const [viewport, scheme] of [
		[PHONE, "light"],
		[DESKTOP, "light"],
		[DESKTOP, "dark"],
		[PHONE, "dark"],
	] as const) {
		await page.behavior.setViewport(viewport, scheme);
		assertStatus("At least 1.2M tokens recorded");
		assert.equal(document.activeElement === summary, true);
	}
	await user.keyboard("{Enter}");
	await waitFor(() => assert.equal(graph.open, true));
	const slider = await screen.findByRole<HTMLInputElement>("slider");
	await waitFor(() => {
		assert.ok(rotation().b > 0.99, "the open chevron points down");
		assertAxis(slider, 1);
	});
	assert.equal(getComputedStyle(slider).direction, "ltr", "the time axis keeps the same chronology in RTL");
	await page.behavior.setViewport(DESKTOP, "light");
	await waitFor(() => assertAxis(slider));
	await user.tab();
	assert.equal(document.activeElement === slider, true, "Tab enters the expanded chart");
	await user.keyboard("{Shift>}{Tab}{/Shift}");
	assert.equal(document.activeElement === summary, true);
	await user.keyboard("[Space]");
	await waitFor(() => assertStatus("At least 1.2M tokens recorded"));
	assert.equal(document.activeElement === summary, true);
	assert.deepEqual(page.errors, []);
});
