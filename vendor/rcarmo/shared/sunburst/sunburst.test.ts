import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	arcPath,
	layoutSunburst,
	resolveZoomPath,
	type SunburstNode,
	sunburstColor,
	sunburstDepth,
	sunburstNodeAt,
} from "./sunburst.ts";

const tree: SunburstNode = {
	name: "root",
	size: 100,
	children: [
		{
			name: "big",
			size: 60,
			children: [
				{ name: "big-a", size: 45 },
				{ name: "big-b", size: 15 },
			],
		},
		{ name: "small", size: 25 },
		{ name: "tiny", size: 0.01 },
	],
};

describe("layoutSunburst", () => {
	it("partitions angles by share, largest first", () => {
		const segments = layoutSunburst(tree);
		const ring1 = segments.filter((s) => s.depth === 1);
		assert.deepEqual(
			ring1.map((s) => s.node.name),
			["big", "small"],
		);
		assert.equal(ring1[0]!.startAngle, 0);
		assert.ok(Math.abs(ring1[0]!.endAngle - 216) < 1e-9);
		assert.ok(Math.abs(ring1[1]!.endAngle - 306) < 1e-9);
		// Leftover weight (15%) stays empty.
		assert.ok(ring1[1]!.endAngle < 360);
	});

	it("nests children inside the parent angle and reports fractions", () => {
		const segments = layoutSunburst(tree);
		const bigA = segments.find((s) => s.node.name === "big-a")!;
		assert.equal(bigA.depth, 2);
		assert.equal(bigA.startAngle, 0);
		assert.ok(Math.abs(bigA.endAngle - 162) < 1e-9);
		assert.equal(bigA.fraction, 0.45);
		assert.deepEqual(
			bigA.path.map((n) => n.name),
			["big", "big-a"],
		);
		assert.equal(sunburstDepth(segments), 2);
	});

	it("drops segments below the minimum angle and respects maxDepth", () => {
		assert.ok(!layoutSunburst(tree).some((s) => s.node.name === "tiny"));
		assert.ok(layoutSunburst(tree, { maxDepth: 1 }).every((s) => s.depth === 1));
		assert.deepEqual(layoutSunburst({ name: "empty", size: 0 }), []);
	});

	it("clamps children that outweigh the parent", () => {
		const segments = layoutSunburst({
			name: "root",
			size: 10,
			children: [
				{ name: "a", size: 50 },
				{ name: "b", size: 50 },
			],
		});
		for (const segment of segments) {
			assert.ok(segment.endAngle <= 360);
			assert.ok(segment.fraction <= 1);
		}
	});
});

describe("arcPath and colour", () => {
	it("draws an annular segment and survives a full circle", () => {
		assert.match(arcPath(100, 100, 40, 80, 0, 90), /^M 100 20 A 80 80 0 0 1 180 100/);
		assert.equal(
			arcPath(10, 10, 4, 8, 0, 360),
			"M 10 2 A 8 8 0 0 1 10 18 A 8 8 0 0 1 10 2 L 10 6 A 4 4 0 0 0 10 14 A 4 4 0 0 0 10 6 Z",
		);
	});

	it("assigns stable Elanor colour roles and shades deeper paths toward the surface", () => {
		const paths = Array.from({ length: 60 }, (_, i) => `/home/example/folder-${i}`);
		const slots = paths.map((path) => sunburstColor(path, 1));
		assert.equal(new Set(slots).size, 6);
		assert.ok(slots.every((slot) => /^var\(--semantic-color-background-fill-data-viz-[1-6]00,/.test(slot)));
		assert.deepEqual(
			paths.toReversed().map((path) => sunburstColor(path, 1)),
			slots.toReversed(),
		);
		const path = paths[3]!;
		assert.equal(
			sunburstColor(path, 2),
			`color-mix(in oklch, ${slots[3]} 90%, var(--semantic-color-background-surface, Canvas))`,
		);
		assert.equal(sunburstColor(path, 12), sunburstColor(path, 4));
	});
});

describe("sunburstNodeAt", () => {
	it("resolves a zoom path and falls back to the root", () => {
		const big = tree.children![0]!;
		assert.equal(sunburstNodeAt(tree, [big]).name, "big");
		assert.equal(sunburstNodeAt(tree, [{ name: "missing", size: 1 }]).name, "root");
	});
});

describe("resolveZoomPath", () => {
	it("resolves controlled zoom ids and stops at the deepest match", () => {
		const withIds: SunburstNode = {
			name: "root",
			id: "/r",
			size: 100,
			children: [
				{ name: "a", id: "/r/a", size: 60, children: [{ name: "b", id: "/r/a/b", size: 40 }] },
				{ name: "c", id: "/r/c", size: 40 },
			],
		};
		assert.deepEqual(
			resolveZoomPath(withIds, ["/r/a", "/r/a/b"]).map((node) => node.name),
			["a", "b"],
		);
		assert.deepEqual(
			resolveZoomPath(withIds, ["/r/a", "/gone"]).map((node) => node.name),
			["a"],
		);
		assert.deepEqual(resolveZoomPath(withIds, []), []);
	});
});
