// roam-test: server shared/test/scheme.node.ts
// catalogue-test: preferences
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { PreferenceSections } from "@earendil-works/pi-roam/v1/web/preferences";
import { SessionParts } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { assertCloseReporters } from "../../../shared/pane-close/test/close-request.tsx";
import { fixturePage } from "../../../shared/test/component.ts";
import { HydraPane } from "../contract.web.ts";
import { HydraPaneClose, HydraPanePreference, HydraTimeframePreference } from "../pane-contract.ts";
import web from "../web.tsx";

it("closes only matching, closable Hydra tabs in each area of the requesting session", async ({ mock }) => {
	await assertCloseReporters<{ id: number }>({
		contract: HydraPaneClose,
		facet: web,
		part: HydraPane.part,
		request: { id: 1 },
		dedup: { mock, nextId: { id: 2 } },
		serve: (host, setEmit) =>
			host.serve(
				HydraPaneClose,
				(_params, _principal, _admitted, self) => {
					const event = self.events<{ id: number }>();
					setEmit((value) => event.emit(value));
					return { requested: () => event };
				},
				{ admit: () => constant(allow({ granted: ["read"] })) },
			),
	});
});

function PreferencesPage() {
	const Preference = useRegistry(PreferenceSections)?.find(({ name }) => name === "hydra")?.component;
	const parts = useRegistry(SessionParts);
	const part = parts?.find(({ part }) => part === HydraPane.part);
	return (
		<>
			<span
				data-hydra-menu={part?.slot === "side" ? part.opens : undefined}
				data-hydra-command={part?.slot === "side" && part.commands ? "available" : undefined}
				hidden
			/>
			{Preference ? <Preference piece={[]} onPiece={() => {}} /> : null}
		</>
	);
}

for (const width of [375, 1280]) {
	it(`updates personal Hydra preferences from the keyboard at ${width}px`, async () => {
		const viewport = { phone: width < 600, width, height: 800 };
		const page = await fixturePage(
			{
				viewport,
				tree: { workspace: ids.workspace("pi"), kind: ids.kind("pi.things.pi"), name: "This Pi" },
				preferences: [
					[HydraPanePreference, true],
					...(width < 600 ? [] : ([[HydraTimeframePreference, "day"]] as const)),
				],
				builtIns: [
					"things",
					"chrome",
					"commands",
					"preferences",
					"sessions",
					"transcript",
					"mentions",
					"layout",
					"coding",
				],
				facets: [{ name: "rcarmo.hydra", facet: web }],
			},
			context,
		);
		try {
			page.render(<PreferencesPage />);
			const toggle = await page.screen.findByRole("checkbox", { name: "Show Hydra in session menus" });
			const initial = await page.screen.findByRole("button", { name: width < 600 ? "Hour" : "Day", pressed: true });
			assert.ok(page.screen.getByText("Default chart window"));
			assert.ok(page.screen.getByText(/up to seven days of chart history/));
			assert.ok(document.querySelector('[data-hydra-menu="menu"][data-hydra-command="available"]'));
			toggle.focus();
			await page.behavior.setViewport(viewport, "dark");
			await waitFor(() => assert.equal(document.activeElement === toggle, true));
			await page.user.keyboard(" ");
			await waitFor(() => assert.ok(document.querySelector('[data-hydra-menu="open"]:not([data-hydra-command])')));
			assert.equal(toggle.getAttribute("aria-checked"), "false");
			assert.equal(initial.getAttribute("aria-pressed"), "true");

			const week = page.screen.getByRole("button", { name: "Week" });
			week.focus();
			await page.user.keyboard("{Enter}");
			// With a real server the selected value can arrive before the save action re-enables the buttons.
			await waitFor(() => {
				assert.equal(week.getAttribute("aria-pressed"), "true");
				assert.ok(!week.matches(':disabled, [aria-disabled="true"]'));
			});
			week.focus();
			assert.ok(document.activeElement === week, "Week has focus before the live scheme change");
			await page.behavior.setViewport(viewport, "light");
			await waitFor(() => assert.equal(document.activeElement === week, true));
			assert.equal(toggle.getAttribute("aria-checked"), "false");
			assert.equal(week.getAttribute("aria-pressed"), "true");
			await page.user.click(toggle);
			await waitFor(() =>
				assert.ok(document.querySelector('[data-hydra-menu="menu"][data-hydra-command="available"]')),
			);
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(context);
		}
	});
}
