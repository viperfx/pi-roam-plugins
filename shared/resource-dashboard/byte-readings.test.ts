import { describe, expect, test } from "bun:test";
import { formatBinaryBytes, formatByteRate, formatRamBytes } from "./byte-readings.ts";

const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

describe("dashboard byte readings", () => {
	test("RAM progresses from decimal MB to GB and TB at the raw byte thresholds", () => {
		expect(formatRamBytes(0)).toBe("0 MB");
		expect(formatRamBytes(1)).toBe(`<${fmt.format(0.01)} MB`);
		expect(formatRamBytes(312_000_000)).toBe("312 MB");
		expect(formatRamBytes(999_999_999)).toMatch(/ MB$/);
		expect(formatRamBytes(1_000_000_000)).toBe("1 GB");
		expect(formatRamBytes(4 * 1024 ** 3)).toBe(`${fmt.format(4.29)} GB`);
		expect(formatRamBytes(1_000_000_000_000)).toBe("1 TB");
	});

	test("binary counters and rates choose a unit independently and retain their meaning", () => {
		for (const [bytes, display] of [
			[0, "0 B"],
			[1023, `${fmt.format(1023)} B`],
			[1024, "1 KiB"],
			[1024 ** 2, "1 MiB"],
			[1024 ** 3, "1 GiB"],
			[1024 ** 4, "1 TiB"],
			[1024 ** 5, "1 PiB"],
		] as const) {
			expect(formatBinaryBytes(bytes)).toBe(display);
			expect(formatByteRate(bytes)).toBe(`${display}/s`);
		}
		expect(formatByteRate(0.5)).toBe(`${fmt.format(0.5)} B/s`);
	});

	test("missing and invalid values are not zeroes or rates", () => {
		for (const bytes of [null, -1, NaN, Infinity]) {
			expect(formatRamBytes(bytes)).toBe("–");
			expect(formatBinaryBytes(bytes)).toBe("–");
			expect(formatByteRate(bytes)).toBe("–");
		}
	});
});
