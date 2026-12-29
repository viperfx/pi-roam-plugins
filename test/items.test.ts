// The project's list of files and artifacts: one row each, folders first, sorted and searched.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { EpochMs, ThingId } from "@earendil-works/pi-roam/v1";
import type { ProjectFile } from "../contract.ts";
import { fileKey, fileName, type Item, listItems, samePin } from "../src/shared/items.ts";

const file = (path: string) => ({ machine: "m1", path }) as ProjectFile;
const row = (path: string, at: number, kind: "file" | "folder" = "file", added = false): Item => ({
	key: fileKey(file(path)),
	kind,
	name: path.split("/").at(-1)!,
	file: file(path),
	size: 1,
	added,
	at: at as EpochMs,
	pin: { kind: "file", file: file(path) },
});
const items = [row("/w/b.png", 3, "file", true), row("/w/a.png", 5), row("/w/films", 1, "folder"), row("/w/b.png", 3)];
const names = (query: string, by: "name" | "changed", down: boolean) =>
	listItems(items, query, { by, down }).map(({ name }) => name);

it("lists each file once, folders first", () => {
	assert.deepEqual(names("", "changed", true), ["films", "a.png", "b.png"]);
	assert.deepEqual(names("", "name", true), ["films", "b.png", "a.png"]);
	const twice = listItems(items, "b.png", { by: "name", down: false });
	assert.equal(twice.length, 1);
	assert.equal(twice[0]!.kind !== "thing" && twice[0]!.added, true, "the added one, which can be removed");
});

it("names an upload as the person's file was named", () => {
	assert.equal(fileName("/Pi/uploads/01a2/be28e7ff-shot.png"), "shot.png");
	assert.equal(fileName("/w/be28e7ff-shot.png"), "be28e7ff-shot.png");
});

it("knows a pinned thing by its id, whatever its name was", () => {
	const thing = "t1" as ThingId;
	assert.equal(samePin({ kind: "thing", thing, name: "Old" }, { kind: "thing", thing, name: "New" }), true);
	assert.equal(samePin({ kind: "file", file: file("/a") }, { kind: "thing", thing, name: "a" }), false);
});
