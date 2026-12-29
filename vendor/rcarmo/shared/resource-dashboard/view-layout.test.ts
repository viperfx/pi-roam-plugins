import assert from "node:assert/strict";
import { it } from "node:test";
import {
	type DashboardSection,
	findSection,
	MAX_LAYOUT_SECTIONS,
	MAX_SECTION_PINS,
	saveSection,
	togglePin,
} from "./view-layout.ts";

it("ages out the oldest changed section and removes restored defaults", () => {
	const row: DashboardSection = { thing: "source", environment: 1, section: "containers", collapsed: true, pins: [] };
	const entries = Array.from({ length: MAX_LAYOUT_SECTIONS }, (_, i) => ({ ...row, environment: i + 2 }));
	const next = saveSection(entries, row);
	assert.equal(next.length, MAX_LAYOUT_SECTIONS);
	assert.deepEqual(next[0], row);
	assert.equal(next.at(-1)?.environment, MAX_LAYOUT_SECTIONS);
	assert.deepEqual(findSection(next, { ...row, environment: MAX_LAYOUT_SECTIONS + 1 }), {
		...row,
		environment: MAX_LAYOUT_SECTIONS + 1,
		collapsed: false,
	});
	assert.deepEqual(saveSection(next, { ...row, collapsed: false }), next.slice(1));
});

it("makes room for a new pin even if the oldest resource is no longer loaded", () => {
	const pins = Array.from({ length: MAX_SECTION_PINS }, (_, i) => String(i));
	assert.deepEqual(togglePin(pins, "new"), ["new", ...pins.slice(0, -1)]);
	assert.deepEqual(togglePin(pins, "0"), pins.slice(1));
});
