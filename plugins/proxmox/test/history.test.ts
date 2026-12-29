import assert from "node:assert/strict";
import { it } from "node:test";
import { nearestBucket } from "../../../shared/sparkline/path.ts";
import { buildHistory } from "../history.ts";

it("keeps the whole window including zeroes, breaks at missing timestamps and refuses invalid denominators", () => {
	const points = Array.from({ length: 60 }, (_, i) => ({
		time: 60 * (i + 1),
		cpu: i ? 0 : 1,
		memused: 4,
		memtotal: i ? 8 : 4,
		rootused: -1,
		roottotal: 0,
	}));
	points.splice(8, 1);
	const result = buildHistory([null, ...points.reverse(), { time: 3660, cpu: NaN }, { time: 3720, cpu: null }], false);
	assert.equal(result.last, 3600);
	assert.equal(result.end, 3720);
	assert.equal(result.step, 60);
	const [cpu, ram, disk] = result.usage;
	assert.equal(cpu?.peak, 1);
	assert.equal(cpu?.mean, 1 / 59);
	assert.equal(cpu?.path.match(/M /g)?.length, 2);
	assert.equal(result.times[8], 540);
	assert.equal(cpu?.values[8], null);
	assert.equal(nearestBucket(result.times, (540 - result.first) / (result.end - result.first)), 8);
	assert.equal(ram?.mean, 4);
	assert.equal(ram?.max, 8);
	assert.equal(disk?.mean, null);
	assert.equal(disk?.path, "");
});

it("plots node root storage in bytes, including increases while capacity grows", () => {
	const gib = 1024 ** 3;
	const root = buildHistory(
		[
			{ time: 60, rootused: 64 * gib, roottotal: 128 * gib },
			{ time: 120, rootused: 80 * gib, roottotal: 256 * gib },
			{ time: 180, roottotal: 256 * gib },
			{ time: 240, rootused: 81 * gib },
		],
		false,
	).usage.find((line) => line.label === "rootDisk");
	assert.ok(root);
	assert.equal(root.unit, "bytes");
	assert.deepEqual(root.values, [64 * gib, 80 * gib, null, 81 * gib]);
	assert.equal(root.mean, 75 * gib);
	assert.equal(root.peak, 81 * gib);
	assert.equal(root.max, 256 * gib);
	assert.match(root.path, /^M 0\.00 17\.50 L 53\.33 16\.13/);
});

it("keeps paired guest rates on one scale and never extrapolates one sample across the window", () => {
	const r = buildHistory([{ time: 60, mem: 5, maxmem: 10, diskread: 0, diskwrite: 1234, cpu: 0 }], true);
	assert.equal(r.usage[1]?.peak, 5);
	assert.equal(r.usage[1]?.max, 10);
	assert.equal(r.extra[0]?.max, 1234);
	assert.equal(r.extra[0]?.mean, 0);
	assert.doesNotMatch(r.usage[0]!.path, /L 160/);
	assert.equal(buildHistory([{ time: 60, cpu: null }], false).last, 0);
});

it("plots absolute RAM use even when the reported capacity changes or is missing", () => {
	const node = buildHistory(
		[
			{ time: 60, memused: 250_000_000, memtotal: 750_000_000, memavailable: 500_000_000 },
			{ time: 120, memused: 900_000_000, memtotal: 1_500_000_000, memavailable: 600_000_000 },
			{ time: 180, memtotal: 1_500_000_000, memavailable: 100_000_000 },
		],
		false,
	);
	const guest = buildHistory(
		[
			{ time: 60, mem: 250_000_000, maxmem: 1_500_000_000, freemem: 1_250_000_000 },
			{ time: 120, mem: 900_000_000, freemem: 600_000_000 },
			{ time: 180, maxmem: 1_500_000_000, freemem: 100_000_000, memhost: 300_000_000 },
		],
		true,
	);
	for (const history of [node, guest]) {
		const ram = history.usage.find((line) => line.label === "ram");
		assert.ok(ram);
		assert.deepEqual(ram.values, [250_000_000, 900_000_000, null]);
		assert.equal(ram.mean, 575_000_000);
		assert.equal(ram.peak, 900_000_000);
		assert.equal(ram.max, 1_500_000_000);
		assert.equal(ram.last, 120);
		assert.equal(ram.path, "M 0.00 19.33 L 80.00 9.80");
	}
});

it("does not clip valid used bytes above the reported guest capacity", () => {
	const ram = buildHistory([{ time: 60, mem: 5_000_000_000, maxmem: 4_000_000_000 }], true).usage[1];
	assert.equal(ram?.peak, 5_000_000_000);
	assert.equal(ram?.max, 5_000_000_000);
});
