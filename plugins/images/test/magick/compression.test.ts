import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { magickRunner } from "../../run-codec.ts";

it("selects TIFF compression in the final encoded output without enabling arbitrary defines", async () => {
	const run = magickRunner(fileURLToPath(new URL("../../", import.meta.url)));
	const job = {
		action: "magick" as const,
		inputs: [],
		sources: [],
		canvas: { width: 8, height: 8, color: "#ffffff" },
		format: "tiff" as const,
	};
	for (const [method, tag] of [
		["none", 1],
		["lzw", 5],
		["zip", 8],
	] as const) {
		const result = await run({ ...job, steps: [{ op: "image.setCompression", args: { method } }] }, [], undefined);
		const bytes = Buffer.from(result.bytes!);
		const little = bytes.subarray(0, 2).toString() === "II";
		const u16 = (offset: number) => (little ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset));
		const base = little ? bytes.readUInt32LE(4) : bytes.readUInt32BE(4);
		const offsets = Array.from({ length: u16(base) }, (_, index) => base + 2 + index * 12);
		assert.equal(u16(offsets.find((offset) => u16(offset) === 259)! + 8), tag, method);
	}
	await assert.rejects(
		run({ ...job, format: "png", steps: [{ op: "image.setCompression", args: { method: "lzw" } }] }, [], undefined),
	);
	const png = PNG.sync.write(new PNG({ width: 8, height: 8 }));
	const input = { type: "png" as const, length: png.length };
	await assert.rejects(
		run(
			{
				action: "magick",
				format: "tiff",
				inputs: [input, input],
				sources: [],
				frame: 1,
				steps: [{ op: "image.setCompression", args: { method: "lzw" } }],
			},
			[png, png],
			undefined,
		),
	);
});
