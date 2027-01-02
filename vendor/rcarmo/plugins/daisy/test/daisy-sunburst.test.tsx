// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { waitFor } from "@testing-library/dom";
import { useState } from "react";
import { Sunburst } from "../../../shared/sunburst/sunburst.tsx";
import { fixturePage } from "../../../shared/test/component.ts";
import type { ScanResult } from "../contract.ts";
import web, { DaisyResultView } from "../web.tsx";

const root = `/fixture/${"W".repeat(90)}`;
const folder = `${root}/Projects`;
const leafName = "界".repeat(50);
const leaf = `${folder}/${leafName}`;
const result: ScanResult = {
	scanId: "chart-fixture",
	machine: "fixture-machine",
	machineName: "Fixture machine",
	root,
	method: "du",
	totalBytes: 100,
	capacityBytes: null,
	freeBytes: null,
	scannedAt: "2026-12-29T10:00:00.000Z",
	depth: 6,
	nodes: [
		{ path: root, name: root, parent: -1, size: 100, kind: "dir", depth: 0, partial: false },
		{ path: `${root}/Videos`, name: "Videos", parent: 0, size: 60, kind: "dir", depth: 1, partial: false },
		{ path: folder, name: "Projects", parent: 0, size: 40, kind: "dir", depth: 1, partial: false },
		{ path: leaf, name: leafName, parent: 2, size: 40, kind: "file", depth: 2, partial: false },
	],
	truncated: false,
	skipped: 0,
	warnings: [],
	trigger: "manual",
	previousScanId: null,
	changedCount: 0,
	totalDeltaBytes: 0,
	changed: [],
};

function Fixture({
	onZoom,
	peerZoom,
	accept = true,
}: {
	onZoom?: (path: readonly string[]) => void;
	peerZoom?: readonly string[];
	accept?: boolean;
}) {
	const [zoom, setZoom] = useState<readonly string[]>([]);
	return (
		<>
			<button type="button">Outside chart</button>
			<DaisyResultView
				result={result}
				zoomPath={peerZoom ?? zoom}
				onSelectSegment={(_selected, path) => {
					onZoom?.(path);
					if (accept) setZoom(path);
				}}
			/>
		</>
	);
}

const viewport = (width: number) => ({ phone: width < 600, width, height: 900 });
const mount = (width: number, colorScheme: "light" | "dark") =>
	fixturePage({ viewport: viewport(width), colorScheme, facets: [{ name: "rcarmo.daisy", facet: web }] }, context);
const activeSegment = () => document.activeElement?.getAttribute("data-sunburst-segment");
const currentCrumb = () => document.querySelector<HTMLButtonElement>('[data-sunburst] button[aria-current="true"]');
const activeCrumb = () => (document.activeElement === currentCrumb() ? currentCrumb()?.textContent : null);
const chart = () => {
	const element = document.querySelector<SVGSVGElement>("[data-sunburst] svg");
	assert.ok(element);
	return element;
};

for (const width of [390, 1280]) {
	it(`keeps focus through Daisy's controlled zoom and live theme changes at ${width}px`, async (t) => {
		const lightFirst = width === 1280;
		const page = await mount(width, lightFirst ? "light" : "dark");
		t.after(() => page.close(context));
		const keysOutside: string[] = [];
		const zooms: (readonly string[])[] = [];
		const observe = (event: KeyboardEvent) => keysOutside.push(event.key);
		document.addEventListener("keydown", observe);
		t.after(() => document.removeEventListener("keydown", observe));
		page.render(<Fixture onZoom={(path) => zooms.push(path)} />);
		const outside = await page.screen.findByRole("button", { name: "Outside chart" });
		outside.focus();
		await page.user.tab();
		assert.equal(activeSegment(), "Videos");
		await page.user.keyboard("{ArrowRight}");
		assert.equal(activeSegment(), "Projects");
		const rootLeaf = [...chart().querySelectorAll<SVGPathElement>("[data-sunburst-segment]")].find(
			(path) => path.getAttribute("data-sunburst-segment") === leafName,
		);
		assert.ok(rootLeaf);
		const role = rootLeaf.getAttribute("fill");
		assert.equal(
			role?.match(/--semantic-color-background-fill-data-viz-[1-6]00/)?.[0],
			document.activeElement?.getAttribute("fill")?.match(/--semantic-color-background-fill-data-viz-[1-6]00/)?.[0],
			"a descendant keeps its top-level branch hue",
		);
		const geometry = rootLeaf.getAttribute("d");
		const fill = getComputedStyle(rootLeaf).fill;
		const token = role?.match(/--semantic-color-background-fill-data-viz-[1-6]00/)?.[0];
		assert.ok(token);
		const schemeRoot = document.documentElement;
		const previous = schemeRoot.style.getPropertyValue(token);
		try {
			schemeRoot.style.setProperty(token, "oklch(62% 0.18 145)");
			await waitFor(() => assert.notEqual(getComputedStyle(rootLeaf).fill, fill));
			assert.equal(rootLeaf.getAttribute("d"), geometry);
			assert.equal(activeSegment(), "Projects");
		} finally {
			if (previous) schemeRoot.style.setProperty(token, previous);
			else schemeRoot.style.removeProperty(token);
		}
		await page.user.keyboard("{Enter}");
		await waitFor(() => assert.equal(activeSegment(), leafName));
		assert.equal(
			document.activeElement?.getAttribute("fill"),
			role,
			"drilling in keeps the branch role and absolute-depth shade",
		);
		await page.user.keyboard(" ");
		await waitFor(() => assert.equal(activeCrumb(), leafName));

		// These are real HTML layout boxes inside the SVG, not character-count estimates.
		const svg = chart();
		const box = svg.querySelector("foreignObject");
		const label = box?.querySelector("div > div:last-child");
		assert.ok(box && label);
		const { width: size, height: svgHeight } = svg.getBoundingClientRect();
		const labelBox = box.getBoundingClientRect();
		assert.ok(Math.hypot(labelBox.width, labelBox.height) / 2 < size * 0.16);
		assert.ok(Math.abs(labelBox.y + labelBox.height / 2 - (svg.getBoundingClientRect().y + svgHeight / 2)) < 1);
		assert.equal(label.textContent, leafName);
		assert.equal(getComputedStyle(label).textOverflow, "ellipsis");
		assert.ok(label.scrollWidth > label.clientWidth);
		const crumb = page.screen.getByRole("button", { name: leafName });
		assert.equal(crumb === currentCrumb(), true);
		assert.ok(crumb.getBoundingClientRect().width <= svg.parentElement!.clientWidth);
		assert.ok(crumb.matches(":focus-visible"));
		const before = getComputedStyle(label).color;
		await page.behavior.setViewport(viewport(width), lightFirst ? "dark" : "light");
		await waitFor(() => assert.notEqual(getComputedStyle(label).color, before));
		assert.ok(document.activeElement === crumb, "live theming preserves leaf focus");
		assert.equal(getComputedStyle(crumb).outlineStyle, "solid");

		outside.focus();
		await page.user.keyboard("{Escape}");
		assert.equal(currentCrumb()?.textContent, leafName);
		assert.equal(keysOutside.filter((key) => key === "Escape").length, 1);
		crumb.focus();
		await page.user.keyboard("{Escape}");
		await waitFor(() => assert.equal(activeSegment(), leafName));
		assert.equal(currentCrumb()?.textContent, "Projects");
		await page.user.keyboard("{Escape}");
		await waitFor(() => assert.equal(activeSegment(), "Projects"));
		assert.equal(currentCrumb()?.textContent, "Scan root");
		assert.deepEqual(zooms, [[folder], [folder, leaf], [folder], []]);
		assert.equal(
			keysOutside.some((key) => key === "Enter" || key === " "),
			false,
		);
		assert.equal(keysOutside.filter((key) => key === "Escape").length, 1);
	});
}

it("does not recover focus for controlled updates from outside", async (t) => {
	const page = await mount(900, "light");
	t.after(() => page.close(context));
	const zooms: (readonly string[])[] = [];
	const onZoom = (path: readonly string[]) => zooms.push(path);
	page.render(<Fixture accept={false} onZoom={onZoom} />);
	const crumb = await page.screen.findByRole("button", { name: "Scan root" });
	crumb.focus();
	await page.user.keyboard("{Shift>}{Tab}{/Shift}");
	assert.equal(activeSegment(), "Videos");
	await page.user.keyboard("{ArrowRight}{Enter}");
	await waitFor(() => assert.deepEqual(zooms, [[folder]]));
	assert.equal(activeSegment(), "Projects", "zoom refused by the controller");
	// A later update to that very path is not a keyboard acknowledgement. The removed
	// segment loses browser focus, but the chart must not assign a new focus target.
	page.render(<Fixture peerZoom={[folder]} onZoom={onZoom} />);
	await waitFor(() => assert.equal(currentCrumb()?.textContent, "Projects"));
	assert.equal(document.activeElement === document.body, true);

	const outside = page.screen.getByRole("button", { name: "Outside chart" });
	outside.focus();
	page.render(<Fixture peerZoom={[folder, leaf]} onZoom={onZoom} />);
	await waitFor(() => assert.equal(currentCrumb()?.textContent, leafName));
	assert.equal(document.activeElement === outside, true);
});

it("returns focus through an uncontrolled keyboard zoom, but not a pointer zoom", async (t) => {
	const page = await mount(900, "light");
	t.after(() => page.close(context));
	const zooms: string[] = [];
	page.render(
		<Sunburst
			root={{
				name: "Root",
				size: 10,
				children: [
					{ name: "Leaf", size: 8 },
					{ name: "Other", size: 2 },
				],
			}}
			labels={{
				chart: "Chart",
				summary: "One branch",
				root: "Root",
				zoomOut: (parent) => `Go up to ${parent}`,
				segment: (node) => node.name,
				formatSize: String,
			}}
			onSelect={(node) => zooms.push(node.name)}
		/>,
	);
	const crumb = await page.screen.findByRole("button", { name: "Root" });
	crumb.focus();
	await page.user.keyboard("{Shift>}{Tab}{/Shift}");
	assert.equal(activeSegment(), "Leaf");
	await page.user.keyboard("{Enter}");
	await waitFor(() => assert.equal(activeCrumb(), "Leaf"));
	await page.user.keyboard("{Shift>}{Tab}{/Shift}");
	assert.equal(document.activeElement === crumb, true);
	await page.user.keyboard(" ");
	await waitFor(() => assert.equal(activeSegment(), "Leaf"));

	const svg = chart();
	const { left, top, width, height } = svg.getBoundingClientRect();
	// Aim inside the arc: its bounding-box midpoint is in the hole.
	const point = { x: left + width * 0.75, y: top + height * 0.5 };
	assert.equal(document.elementFromPoint(point.x, point.y)?.getAttribute("data-sunburst-segment"), "Leaf");
	await page.user.mouse.move(point);
	await page.user.mouse.down();
	await page.user.mouse.up();
	await waitFor(() => assert.equal(currentCrumb()?.textContent, "Leaf"));
	assert.equal(activeCrumb(), null, "pointer zoom into a leaf does not focus its breadcrumb");
	const up = await page.screen.findByRole("button", { name: "Go up to Root" });
	assert.equal(document.elementFromPoint(left + width / 2, top + height / 2) === up, true);
	up.focus();
	await page.user.keyboard("{Enter}");
	await waitFor(() => assert.equal(currentCrumb()?.textContent, "Root"));
	assert.equal(activeSegment(), "Leaf", "keyboard centre activation returns focus to the originating segment");
	assert.deepEqual(zooms, ["Leaf", "Root", "Leaf", "Root"]);
});

it("uses Elanor surface, selection, presence and live focus colours for segment outlines", async (t) => {
	const page = await mount(900, "light");
	t.after(() => page.close(context));
	const tokens = {
		"--semantic-color-background-surface": "rgb(245, 240, 235)",
		"--semantic-color-border-primary": "rgb(22, 38, 48)",
		"--semantic-color-border-information": "rgb(15, 97, 140)",
		"--semantic-color-text-message-sender-1": "rgb(122, 64, 101)",
		"--semantic-color-focus-ring": "rgb(18, 123, 92)",
	} as const;
	const style = document.documentElement.style;
	for (const [key, value] of Object.entries(tokens)) {
		const previous = style.getPropertyValue(key);
		t.after(() => {
			if (previous) style.setProperty(key, previous);
			else style.removeProperty(key);
		});
		style.setProperty(key, value);
	}
	const video = `${root}/Videos`;
	function render(changed: boolean) {
		page.render(
			<>
				<button type="button">Before chart</button>
				<DaisyResultView
					result={changed ? { ...result, changed: [{ path: leaf, deltaBytes: 2 }] } : result}
					selectedPath={folder}
					peerSegments={[{ id: video, color: "var(--semantic-color-text-message-sender-1)" }]}
				/>
			</>,
		);
	}
	const path = (name: string) => {
		const element = [...chart().querySelectorAll<SVGPathElement>("[data-sunburst-segment]")].find(
			(segment) => segment.getAttribute("data-sunburst-segment") === name,
		);
		assert.ok(element);
		return element;
	};
	const stroke = (name: string) => getComputedStyle(path(name)).stroke;
	render(false);
	const before = await page.screen.findByRole("button", { name: "Before chart" });
	assert.equal(stroke(leafName), tokens["--semantic-color-background-surface"]);
	assert.equal(stroke("Projects"), tokens["--semantic-color-border-information"]);
	assert.equal(stroke("Videos"), tokens["--semantic-color-text-message-sender-1"]);
	render(true);
	await waitFor(() => assert.equal(stroke(leafName), tokens["--semantic-color-border-primary"]));
	assert.notEqual(getComputedStyle(path(leafName)).strokeDasharray, "none");

	before.focus();
	await page.user.tab(); // First segment, also selected by a peer.
	assert.equal(activeSegment(), "Videos");
	assert.equal(stroke("Videos"), tokens["--semantic-color-focus-ring"]);
	style.setProperty("--semantic-color-focus-ring", "rgb(185, 71, 22)");
	await waitFor(() => assert.equal(stroke("Videos"), "rgb(185, 71, 22)"));
	assert.equal(activeSegment(), "Videos");
	await page.user.keyboard("{ArrowRight}");
	assert.equal(stroke("Videos"), tokens["--semantic-color-text-message-sender-1"]);
	assert.equal(stroke("Projects"), "rgb(185, 71, 22)");
});

it("draws the pointed segment above both rings with a contrasting, inert outline", async (t) => {
	const page = await mount(900, "light");
	t.after(() => page.close(context));
	page.render(<Fixture />);
	await page.screen.findByRole("button", { name: "Outside chart" });
	const svg = chart();
	const { left, top, width, height } = svg.getBoundingClientRect();
	const point = { x: left + width * 0.73, y: top + height / 2 };
	const arc = document.elementFromPoint(point.x, point.y);
	assert.equal(arc?.getAttribute("data-sunburst-segment"), "Videos");
	await page.user.mouse.move(point);
	const outline = () => svg.querySelector("[data-sunburst-pointer-outline]");
	await waitFor(() => assert.equal(outline()?.querySelector("path")?.getAttribute("d"), arc?.getAttribute("d")));
	const [halo, ink] = [...outline()!.querySelectorAll("path")];
	assert.equal(getComputedStyle(halo!).pointerEvents, "none");
	assert.equal(getComputedStyle(ink!).strokeWidth, "2.5px");
	assert.notEqual(getComputedStyle(ink!).stroke, getComputedStyle(halo!).stroke);
	const before = getComputedStyle(ink!).stroke;
	await page.behavior.setViewport(viewport(900), "dark");
	await waitFor(() => assert.notEqual(getComputedStyle(ink!).stroke, before));
	assert.equal(document.elementFromPoint(point.x, point.y) === arc, true);
	await page.user.mouse.down();
	await page.user.mouse.up();
	await waitFor(() => assert.equal(currentCrumb()?.textContent, "Videos"));
	assert.equal(Boolean(outline()), false);
});
