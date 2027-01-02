import assert from "node:assert/strict";
import { it } from "node:test";
import { OVERVIEW_SIZE, projectOverview, validBox } from "./overview-projection.ts";

it("round-trips an offscreen point and always includes the local view", () => {
	const marks = [{ x: -40, y: -20, w: 12, h: 12 }];
	const view = { x: 900, y: 33, w: 300, h: 261 };
	const map = projectOverview(marks, view);
	assert.ok(map);
	for (const rect of [...marks, view]) {
		const p = map.project(rect);
		assert.ok(p.x >= 0 && p.y >= 0);
		assert.ok(p.x + p.w <= OVERVIEW_SIZE.width && p.y + p.h <= OVERVIEW_SIZE.height);
		const world = map.worldAt(p);
		assert.ok(Math.abs(world.x - rect.x) < 1e-10 && Math.abs(world.y - rect.y) < 1e-10);
	}
});

it("does not pan an unsized canvas or let invalid marks distort projection", () => {
	const view = { x: -20, y: -10, w: 100, h: 40 };
	assert.equal(projectOverview([], { ...view, w: 0 }), undefined);
	assert.equal(projectOverview([], view, { width: 0, height: 22 }), undefined);
	const broken = { ...view, y: Number.NaN };
	assert.equal(validBox(broken), false);
	assert.deepEqual(projectOverview([broken], view)?.project(view), projectOverview([], view)?.project(view));
});

it("peer or later camera updates need not change a pointer gesture's captured projection", () => {
	const view = { x: 0, y: 0, w: 200, h: 200 };
	const mark = { x: 20, y: 30, w: 30, h: 40 };
	const pointer = { x: 90, y: 10 };
	const gesture = projectOverview([mark], view);
	const first = gesture?.worldAt(pointer);
	const far = projectOverview([mark], { ...view, x: 500, y: 500 });
	assert.notDeepEqual(first, far?.worldAt(pointer));
	assert.deepEqual(first, gesture?.worldAt(pointer));
});
