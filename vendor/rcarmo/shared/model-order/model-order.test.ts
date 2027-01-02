import { expect, test } from "bun:test";
import {
	dropIndexForPointer,
	modelOrderIds,
	moveModelId,
	moveModelIdTo,
	reconcileModelOrder,
	reorderModelIds,
	sameModelOrder,
} from "./model-order.ts";

const ids = ["fast", "standard", "deep"];

test("ids keep rank order and collapse duplicates and blanks", () => {
	expect(
		modelOrderIds([
			{ id: "fast", label: "Fast" },
			{ id: "deep", label: "Deep" },
			{ id: "fast", label: "Fast again" },
			{ id: "", label: "Blank" },
		]),
	).toEqual(["fast", "deep"]);
});

test("reordering moves one entry and clamps both ends", () => {
	expect(reorderModelIds(ids, 2, 0)).toEqual(["deep", "fast", "standard"]);
	expect(reorderModelIds(ids, 0, 99)).toEqual(["standard", "deep", "fast"]);
	expect(reorderModelIds(ids, -5, 1)).toEqual(["standard", "fast", "deep"]);
	expect(ids).toEqual(["fast", "standard", "deep"]);
});

test("a no-op move returns the original array so callers can skip saving", () => {
	expect(reorderModelIds(ids, 1, 1)).toBe(ids);
	expect(reorderModelIds(ids, Number.NaN, 0)).toBe(ids);
	expect(moveModelId(ids, "fast", -1)).toBe(ids);
	expect(moveModelId(ids, "deep", 1)).toBe(ids);
	expect(moveModelId(ids, "missing", 1)).toBe(ids);
	expect(moveModelIdTo(ids, "missing", 0)).toBe(ids);
	expect(reorderModelIds(["only"], 0, 0)).toEqual(["only"]);
});

test("moving by delta and to an index agree", () => {
	expect(moveModelId(ids, "standard", -1)).toEqual(["standard", "fast", "deep"]);
	expect(moveModelId(ids, "standard", 1)).toEqual(["fast", "deep", "standard"]);
	expect(moveModelIdTo(ids, "deep", 0)).toEqual(["deep", "fast", "standard"]);
});

test("reconciling drops unavailable ids and appends new ones at the powerful end", () => {
	expect(reconcileModelOrder(["deep", "gone", "fast", "deep"], ["fast", "standard", "deep"])).toEqual([
		"deep",
		"fast",
		"standard",
	]);
	// A newly available model never becomes the fallback by accident.
	expect(reconcileModelOrder([], ["fast", "deep"])).toEqual(["fast", "deep"]);
	expect(reconcileModelOrder(["fast"], [])).toEqual([]);
});

test("the drop index follows the pointer past row midpoints", () => {
	const midpoints = [10, 30, 50];
	expect(dropIndexForPointer(midpoints, 0)).toBe(0);
	expect(dropIndexForPointer(midpoints, 10)).toBe(0);
	expect(dropIndexForPointer(midpoints, 11)).toBe(1);
	expect(dropIndexForPointer(midpoints, 49)).toBe(2);
	expect(dropIndexForPointer(midpoints, 500)).toBe(3);
	expect(dropIndexForPointer([], 10)).toBe(0);
	expect(dropIndexForPointer(midpoints, Number.NaN)).toBe(0);
});

test("same order compares rank, not identity", () => {
	expect(sameModelOrder(ids, ["fast", "standard", "deep"])).toBe(true);
	expect(sameModelOrder(ids, ["deep", "standard", "fast"])).toBe(false);
	expect(sameModelOrder(ids, ["fast", "standard"])).toBe(false);
});

test("drag composition: insertion index converts to final index without overshoot", () => {
	const four = ["a", "b", "c", "d"];
	const midpoints = [10, 30, 50, 70];
	const drag = (from: number, y: number) => {
		const over = dropIndexForPointer(midpoints, y);
		return moveModelIdTo(four, four[from]!, over > from ? over - 1 : over);
	};
	expect(drag(0, 31)).toEqual(["b", "a", "c", "d"]);
	expect(drag(0, 51)).toEqual(["b", "c", "a", "d"]);
	expect(drag(3, 29)).toEqual(["a", "d", "b", "c"]);
	expect(drag(1, 31)).toEqual(four);
	expect(drag(0, 500)).toEqual(["b", "c", "d", "a"]);
	expect(drag(2, 500)).toEqual(["a", "b", "d", "c"]);
});
