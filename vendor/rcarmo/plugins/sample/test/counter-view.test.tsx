// Use the staged catalogue's real server facet for live role changes and an intercepted failed increment.
// catalogue-test: server
import assert from "node:assert/strict";
import { it } from "node:test";
import { defineFacet, invalid, plugin, Translations } from "@earendil-works/pi-roam/v1";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { CounterKind, CounterView } from "../contract.ts";
import sampleWeb from "../web.tsx";

const refusal = plugin("test.refusal").messages({ en: { full: "Counter full" } });

async function openCounter() {
	const page = await componentPage({
		as: "participant",
		builtIns: ["things", "transcript", "mentions", "preferences"],
		facets: [
			{ name: "rcarmo.sample", facet: sampleWeb },
			{
				name: "test.refusal",
				facet: defineFacet((_host, self) => self.contribute(Translations, refusal.translations)),
			},
		],
	});
	const counter = await page.make(CounterKind, { name: "Visits" });
	page.show(counter, CounterView);
	return page;
}

it("counts with Write, shows the count with Read alone, and is gone without a tick", async () => {
	const page = await openCounter();
	await page.user.click(await page.screen.findByRole("button", { name: "+1" }));
	await page.screen.findByText("1");
	assert.ok(document.querySelector("[data-sample-icon]") !== null, "renders the Pi Mosaic & Wire sample icon");
	await page.setRole("viewer");
	await waitFor(() => assert.ok(page.screen.queryByRole("button", { name: "+1" }) === null));
	await page.loaded();
	assert.equal(document.querySelector("[data-counter-count]")?.textContent, "1");
	await page.setRole("none");
	await waitFor(() => assert.ok(page.screen.queryByText("1") === null));
	assert.deepEqual(page.errors, []);
});

it("says why +1 was refused, on the kit's error line", async () => {
	const page = await openCounter();
	const message = refusal.message("full");
	page.calls.refuse(CounterKind, "increment", invalid("args", "counter: full", { message }));
	await page.user.click(await page.screen.findByRole("button", { name: "+1" }));
	await waitFor(() => assert.ok(document.querySelector("[data-error-line]") !== null, "the refusal's line"));
	assert.match(document.querySelector("[data-error-line]")?.textContent ?? "", /Counter full/);
	assert.equal(document.querySelector("[data-counter-count]")?.textContent, "0", "nothing counted");
});
