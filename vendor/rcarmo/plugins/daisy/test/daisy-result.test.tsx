// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, defineFacet } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import { FilesPane } from "@earendil-works/pi-roam/v1/web/files";
import { SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { useState } from "react";
import { FolderTerminalAction } from "../../../shared/folder-terminal.web.ts";
import { fixturePage } from "../../../shared/test/component.ts";
import type { ScanResult } from "../contract.ts";
import web, { DaisyFolderActions, DaisyResultView, inspectedTarget } from "../web.tsx";

const viewport = { width: 1200, height: 900, phone: false };
const session = ids.session("daisy-result");
const root = "/fixture";
const longName = `long-${"b".repeat(230)}`;
const longPath = `${root}/${longName}`;
const file = `${longPath}/nested`;
const remainder = `${root}/(other)`;
const sample: ScanResult = {
	scanId: "fixture-result-1",
	machine: "fixture-machine",
	machineName: "Fixture machine",
	root,
	method: "walk",
	totalBytes: 1000,
	capacityBytes: 4000,
	freeBytes: 2000,
	scannedAt: "2026-12-29T10:00:00.000Z",
	depth: 6,
	nodes: [
		{ path: root, name: root, parent: -1, size: 1000, kind: "dir", depth: 0, partial: true },
		{ path: longPath, name: longName, parent: 0, size: 600, kind: "dir", depth: 1, partial: true },
		{ path: file, name: "nested", parent: 1, size: 300, kind: "file", depth: 2, partial: true },
		{ path: remainder, name: "(other)", parent: 0, size: 400, kind: "other", depth: 1, partial: true },
	],
	truncated: true,
	skipped: 0,
	warnings: [],
	trigger: "manual",
	previousScanId: null,
	changedCount: 0,
	totalDeltaBytes: 0,
	changed: [],
};

async function openResult(t: TestContext, result: ScanResult) {
	const terminalTargets: { session: string; machine: string; folder: string }[] = [];
	const page = await fixturePage(
		{
			viewport,
			builtIns: ["things", "chrome", "preferences", "transcript"],
			facets: [
				{ name: "rcarmo.daisy", facet: web },
				{
					name: "fixture.terminal",
					facet: defineFacet((_host, self) => {
						self.contribute(Components, [
							componentOf(FolderTerminalAction, (target) => (
								<button type="button" onClick={() => terminalTargets.push(target)}>
									Fixture terminal
								</button>
							)),
						]);
					}),
				},
			],
		},
		context,
	);
	t.after(() => page.close(context));
	const opened: unknown[][] = [];
	const side = { area: "fixture-area", open: (...args: unknown[]) => opened.push(args) };
	function Harness() {
		const [selection, select] = useState<{ path: string | null; zoom: readonly string[] }>({ path: null, zoom: [] });
		return (
			<SessionSideProvider value={side}>
				<div data-result-test-pane="" style={{ width: "720px", container: "daisy / inline-size" }}>
					<DaisyFolderActions
						session={session}
						machine={result.machine as MachineId}
						folder={inspectedTarget(result, selection.zoom).folder}
					/>
					<DaisyResultView
						result={result}
						selectedPath={selection.path}
						zoomPath={selection.zoom}
						onSelectSegment={(path, zoom) => select({ path, zoom })}
					/>
				</div>
			</SessionSideProvider>
		);
	}
	page.render(<Harness />);
	return { ...page, opened, terminalTargets };
}

it("names the zoom and scan denominators and warns about incomplete sizes", async (t) => {
	const { screen, errors } = await openResult(t, sample);
	await screen.findByText("Partial scan: some sizes may be missing.");
	await screen.findByText("Scan limited: some entries are not shown.");
	assert.ok(!screen.queryByText(/totals still cover/));
	const chart = within(document.querySelector<HTMLElement>("[data-sunburst]")!);
	const top = chart.getByRole("button", { name: (name) => name.includes(`60% of ${root} — ${longPath}`) });
	fireEvent.click(top);
	await chart.findByRole("button", { name: (name) => name.includes(`50% of ${longPath} — ${longPath}/nested`) });
	await screen.findByText("600 B · 60% of measured total");
	assert.equal(document.querySelector("[data-daisy-current-path] bdi")?.textContent, longPath);
	assert.deepEqual(errors, []);
});

it("opens native Files at the current folder or a leaf’s real parent, without a persistent file list", async (t) => {
	const { behavior, screen, user, opened, terminalTargets, errors } = await openResult(t, sample);
	const open = (path: string) => screen.findByRole("button", { name: `Open in Files: ${path}` });
	const segment = (name: string) => {
		const path = [...document.querySelectorAll("[data-sunburst-segment]")].find(
			(item) => item.getAttribute("data-sunburst-segment") === name,
		);
		assert.ok(path);
		return path;
	};
	const goUp = async () => {
		const svg = document.querySelector("[data-sunburst] svg")!;
		const { left, top, width, height } = svg.getBoundingClientRect();
		const point = { x: left + width / 2, y: top + height / 2 };
		assert.ok(document.elementFromPoint(point.x, point.y)?.hasAttribute("data-sunburst-up"));
		await user.mouse.move(point);
		await user.mouse.down();
		await user.mouse.up();
	};
	const currentZoom = () => document.querySelector('[data-sunburst] button[aria-current="true"]')?.textContent;
	await user.click(await open(root));
	assert.ok(!screen.queryByRole("searchbox"));
	assert.ok(!screen.queryByText("Segments"));
	assert.ok(!document.querySelector("[data-sunburst-up]"));
	fireEvent.click(segment(longName));
	await user.click(await open(longPath));
	fireEvent.click(segment("nested"));
	await waitFor(() => assert.equal(currentZoom(), "nested"));
	assert.equal(document.querySelector("[data-daisy-current-path] bdi")?.textContent, file);
	await user.click(await open(longPath));
	await user.click(await screen.findByRole("button", { name: "Fixture terminal" }));
	assert.deepEqual(terminalTargets, [{ session, machine: sample.machine, folder: longPath }]);
	await goUp();
	await waitFor(() => assert.equal(currentZoom(), longName));
	await goUp();
	await waitFor(() => assert.equal(currentZoom(), "Scan root"));
	assert.ok(!document.querySelector("[data-sunburst-up]"));
	fireEvent.click(segment("(other)"));
	await user.click(await open(root));
	assert.deepEqual(
		opened,
		[root, longPath, longPath, root].map((path) => [FilesPane, { spot: { machine: sample.machine, path } }]),
	);

	const pane = document.querySelector<HTMLElement>("[data-result-test-pane]")!;
	const button = await open(root);
	button.focus();
	for (const width of [282, 720]) {
		pane.style.width = `${width}px`;
		for (const scheme of ["light", "dark"] as const) {
			await behavior.setViewport(viewport, scheme);
			assert.ok(document.activeElement === button);
			assert.ok(pane.scrollWidth <= pane.clientWidth + 1);
		}
	}
	assert.deepEqual(errors, []);
});

it("keeps long names inside the picker and explains the reporting depth instead of claiming a folder is empty", async (t) => {
	const { screen, user, behavior, errors } = await openResult(t, {
		...sample,
		depth: 1,
		nodes: [sample.nodes[0]!, sample.nodes[1]!, sample.nodes[3]!],
		truncated: false,
	});
	const trigger = await screen.findByRole("button", { name: "Files and folders" });
	await behavior.setViewport({ width: 320, height: 780, phone: true }, "dark");
	document.querySelector<HTMLElement>("[data-result-test-pane]")!.style.width = "304px";
	await user.click(trigger);
	const folder = await screen.findByRole("button", { name: `Folder: ${longName}, 600 B` });
	const dialog = screen.getByRole("dialog", { name: "Files and folders" });
	assert.ok(dialog.scrollWidth <= dialog.clientWidth + 1);
	assert.ok(folder.scrollWidth <= folder.clientWidth + 1);
	assert.ok(!dialog.textContent?.includes("(other)"));
	await user.click(folder);
	await waitFor(() => assert.equal(document.querySelector("[data-daisy-current-path] bdi")?.textContent, longPath));
	await user.click(trigger);
	await screen.findByText(/Scan depth 1 reached/);
	assert.ok(!screen.queryByText(/No individual entries/));
	await user.keyboard("{Escape}");
	await waitFor(() => assert.ok(document.activeElement === trigger));
	assert.deepEqual(errors, []);
});
