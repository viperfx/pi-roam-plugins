import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { it } from "node:test";
import { bindingInventory, imageProperties } from "../magick/inventory.ts";
import { byId, primitiveHelp, specs } from "../magick/registry.ts";
import { validate } from "../magick/spec.ts";
import { validateJob } from "../magick-job.ts";

it("classifies every pinned binding method, including overload counts", async () => {
	const locate = createRequire(import.meta.url);
	const file = new URL("./index.d.ts", `file://${locate.resolve("@imagemagick/magick-wasm").replaceAll("\\", "/")}`);
	const raw = await readFile(file);
	assert.equal(
		createHash("sha256").update(raw).digest("hex"),
		"ee0e8ea7ac50c998ce1488565f63c144184538b491943d7b9a05228c5f82d986",
	);
	const declarations = raw.toString();
	const declarationsByScope = {
		image: "export interface IMagickImage extends ",
		collection: "export interface IMagickImageCollection extends ",
		pixels: "export interface IPixelCollection extends ",
		drawing: "export interface IDrawingWand extends ",
		drawables: "export declare class Drawables ",
		paths: "export declare class Paths ",
	};
	const all = new Set<string>();
	for (const [scope, marker] of Object.entries(declarationsByScope)) {
		const start = declarations.indexOf(marker);
		assert.ok(start >= 0 && declarations.indexOf(marker, start + marker.length) < 0);
		const body = declarations.slice(start).split("{\n", 2)[1]?.split("\n}", 1)[0];
		assert.ok(body);
		const declared: Record<string, number> = {};
		for (const [, name] of body.matchAll(/^\s*(\w+)(?:<TReturnType>)?\(/gm)) {
			if (name === "constructor") continue;
			declared[name!] = (Object.hasOwn(declared, name!) ? declared[name!]! : 0) + 1;
			all.add(`${scope}.${name}`);
		}
		assert.deepEqual(declared, bindingInventory[scope as keyof typeof bindingInventory]);
		if (scope === "image")
			assert.deepEqual([...body.matchAll(/^\s*(?:readonly )?(\w+)\??:/gm)].map(([, name]) => name).sort(), [
				...imageProperties,
			]);
	}
	assert.equal(all.size, 267);
	for (const spec of specs) {
		assert.ok(all.has(spec.id), spec.id);
		assert.ok(spec.description);
		assert.doesNotThrow(() => validate(spec.args, spec.example), spec.id);
	}
	assert.equal(specs.length, byId.size);
	const inventory = primitiveHelp({ scope: "magick" });
	assert.ok("entries" in inventory);
	assert.equal(inventory.matches, 267);
	assert.deepEqual(inventory.counts, { direct: 78, adapted: 176, pending: 3, io: 6, unavailable: 4 });
	for (const id of all) {
		const record = primitiveHelp({ primitive: id });
		assert.ok("status" in record);
		if ("status" in record && ["pending", "io", "unavailable"].includes(record.status))
			assert.ok("reason" in record && record.reason);
		else {
			assert.ok("example" in record && "argsSchema" in record);
			const { op, args } = record.example!;
			assert.ok(byId.has(op), id);
			assert.doesNotThrow(() => validate(byId.get(op)!.args, args), id);
		}
	}
});

it("rejects raw selectors, unknown fields, missing destinations and invalid overloads", () => {
	assert.throws(
		() => validateJob({ input: "x.png", steps: [{ op: "image.read", args: { path: "x" } }] }),
		/unavailable/,
	);
	assert.throws(() => validateJob({ input: "x.png", steps: [{ op: "image.strip" }] }), /explicit output/);
	assert.throws(
		() =>
			validateJob({ input: "x.png", output: "y.png", steps: [{ op: "image.strip", args: { shell: "ignored" } }] }),
		/Unexpected field/,
	);
	assert.throws(
		() => validateJob({ input: "x.png", output: "y.png", steps: [{ op: "image.resize", args: { width: 100 } }] }),
		/Missing.*height/,
	);
	assert.throws(
		() =>
			validateJob({
				input: "x.png",
				output: "y.png",
				steps: [{ op: "image.resize", args: { width: 100_000, height: 20 } }],
			}),
		/Invalid.*width/,
	);
	assert.throws(
		() =>
			validateJob({
				input: "x.png",
				output: "y.png",
				sources: [{ id: "other", path: "b.png" }],
				steps: [{ op: "image.strip" }],
			}),
		/unused auxiliary/,
	);
	assert.throws(
		() =>
			validateJob({
				input: "x.png",
				canvas: { width: 3, height: 3, color: "#ffffff" },
				steps: [{ op: "image.strip" }],
			}),
		/either/,
	);
	assert.throws(
		() =>
			validateJob({
				input: "x.png",
				output: "y.png",
				steps: [{ op: "image.transparent", args: { color: "#ffffff\n" } }],
			}),
		/color/,
	);
	assert.throws(
		() =>
			validateJob({
				canvas: { width: 3, height: 3, color: "#ffffff\n" },
				output: "y.png",
				steps: [{ op: "image.strip" }],
			}),
		/canvas color/,
	);
	assert.throws(
		() =>
			validateJob({
				input: "x.png",
				output: "y.png",
				sources: [{ id: "mask\n", path: "b.png" }],
				steps: [{ op: "image.setWriteMask", args: { source: "mask\n" } }],
			}),
		/source identifier/,
	);
	assert.throws(
		() =>
			validateJob({
				input: "x.png",
				output: "y.png",
				steps: [{ op: "image.setCompression", args: { method: "lzw" } }],
			}),
		/requires TIFF/,
	);
	assert.throws(
		() => validateJob({ input: "x.png", output: "y.png", steps: [{ op: "drawing.line" }] }),
		/use image.draw commands/,
	);
});

// The repository's default runner discovers only top-level test files.
for (const name of (await readdir(new URL("./magick/", import.meta.url))).sort()) {
	if (/^[a-z0-9-]+\.test\.ts$/.test(name)) await import(new URL(`./magick/${name}`, import.meta.url).href);
}
