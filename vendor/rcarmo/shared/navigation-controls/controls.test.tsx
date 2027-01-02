// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { within } from "@testing-library/dom";
import { useState } from "react";
import { changeScheme } from "../test/scheme.node.ts";
import { OverviewMap } from "./overview-map.tsx";
import { ZoomStrip } from "./zoom-strip.tsx";

it("uses a controlled strip without a camera and preserves focus on live scheme changes", async () => {
	const page = await componentPage({ colorScheme: "light", viewport: { width: 900, height: 600, phone: false } });
	function Timeline() {
		const [step, setStep] = useState(0);
		return (
			<ZoomStrip
				value={["Fit", "1.5×", "2×"][step]!}
				labels={{ group: "Time scale", zoomIn: "Zoom in", zoomOut: "Zoom out", fit: "Fit all" }}
				canZoomOut={step > 0}
				onStep={(by) => setStep(Math.min(2, Math.max(0, step + by)))}
				onFit={() => setStep(0)}
			/>
		);
	}
	await page.render(<Timeline />);
	const zoom = await page.screen.findByRole("button", { name: "Zoom in" });
	await page.user.click(zoom);
	await page.screen.findByText("1.5×");
	await page.setViewport({ width: 315, height: 520, phone: true });
	await changeScheme("dark");
	assert.ok(matchMedia("(prefers-color-scheme: dark)").matches);
	assert.equal(document.activeElement, zoom);
	assert.ok(page.screen.queryByText("1.5×"));
	await page.user.click(page.screen.getByRole("button", { name: "Fit all" }));
	await page.screen.findByText("Fit");
	assert.deepEqual(page.errors, []);
});

it("moves one read-only view by keys without moving a peer or another tab", async () => {
	const page = await componentPage({ colorScheme: "dark", viewport: { width: 420, height: 680, phone: true } });
	const marks = [{ id: "A", x: 10, y: 30, w: 60, h: 40 }];
	function View({ title }: { title: string }) {
		const [x, setX] = useState(0);
		return (
			<section aria-label={title}>
				<output>{x}</output>
				<OverviewMap
					marks={marks}
					visible={{ x, y: 0, w: 80, h: 48 }}
					peers={[{ id: "agent-tab", label: "Agent", x: 4000, y: 20, w: 70, h: 80 }]}
					label="Map overview"
					instructions="Arrow keys pan; Enter recentres"
					onCentre={(point) => setX(point.x - 40)}
				/>
			</section>
		);
	}
	await page.render(
		<>
			<View title="Reader" />
			<View title="Reader's second tab" />
			<View title="Editor" />
		</>,
	);
	const reader = within(await page.screen.findByRole("region", { name: "Reader" }));
	const target = reader.getByRole("button", { name: "Map overview" });
	target.focus();
	await page.user.keyboard("{ArrowRight}");
	await reader.findByText("20");
	assert.equal(
		within(page.screen.getByRole("region", { name: "Reader's second tab" })).getByText("0").textContent,
		"0",
	);
	assert.equal(within(page.screen.getByRole("region", { name: "Editor" })).getByText("0").textContent, "0");
	await page.user.keyboard("{Enter}");
	await reader.findByText("0");
	assert.equal(document.activeElement, target);
	assert.deepEqual(page.errors, []);
});
