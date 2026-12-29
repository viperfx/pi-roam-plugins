import assert from "node:assert/strict";
import { it } from "node:test";
import { binAt, binBoundary, binTimeFormatter, boundaryTicks, fitBoundaryTicks } from "../model-usage-axis.ts";

const utc = { locale: "en-GB", timeZone: "UTC" };
const ms = (value: string) => Date.parse(value);

it("uses actual unequal-as-milliseconds boundaries and one closed rightmost slot", () => {
	const period = { start: 5_000, end: 9_013 };
	assert.equal(binBoundary(period, 3, 0), period.start);
	assert.equal(binBoundary(period, 3, 1), period.start + 4_013 / 3);
	assert.equal(binBoundary(period, 3, 3), period.end);
	assert.deepEqual(
		[-0.1, 0, 0.32, 1 / 3, 0.66, 0.67, 1, 1.1].map((position) => binAt(position, 3)),
		[0, 0, 0, 1, 1, 2, 2, 2],
	);
	const ticks = boundaryTicks(period, 3, utc);
	assert.deepEqual(
		ticks.map(({ fraction }) => fraction),
		[0, 1 / 3, 2 / 3, 1],
	);
	assert.deepEqual(
		ticks.map(({ label }) => label),
		["0:00:05", "0:00:06", "0:00:07", "0:00:09"],
	);
	assert.match(binTimeFormatter(utc)(5_000, 6_337.667), /00:00:05\.000.*00:00:06\.338/);
});

it("handles no bins, one bin, equal timestamps and sub-second data", () => {
	const instant = { start: 5_000, end: 5_000 };
	assert.deepEqual(boundaryTicks(instant, 0, utc), []);
	assert.deepEqual(boundaryTicks(instant, 1, utc), [{ at: 5_000, fraction: 0, label: "0:00:05" }]);
	const ticks = boundaryTicks({ start: 5_011, end: 5_999 }, 1, utc);
	assert.deepEqual(
		ticks.map(({ label }) => label),
		["0:00:05.011", "0:00:05.999"],
	);
	assert.deepEqual(fitBoundaryTicks(ticks, [68, 68], 144), [0, 1]);
	assert.deepEqual(fitBoundaryTicks(ticks, [68, 68], 143), [0]);
	assert.deepEqual(fitBoundaryTicks(ticks, [68, 68], 30), []);
	assert.match(binTimeFormatter(utc)(5_011, 5_011), /0:00:05\.011/);
	assert.doesNotMatch(binTimeFormatter(utc)(5_011, 5_011), /–/);
});

it("reveals the centre, quarters and intervening boundaries as actual labels fit", () => {
	const ticks = boundaryTicks({ start: 0, end: 8 * 60_000 }, 8, utc);
	const widths = ticks.map(() => 40);
	assert.deepEqual(fitBoundaryTicks(ticks, widths, 130), [0, 8]);
	assert.deepEqual(fitBoundaryTicks(ticks, widths, 136), [0, 4, 8]);
	assert.deepEqual(fitBoundaryTicks(ticks, widths, 272), [0, 2, 4, 6, 8]);
	assert.deepEqual(fitBoundaryTicks(ticks, widths, 544), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

it("formats minute, hour and local multi-day runs without rewriting boundaries", () => {
	const daytime = boundaryTicks({ start: ms("2026-04-04T08:13:30Z"), end: ms("2026-04-04T18:13:30Z") }, 4, utc);
	assert.deepEqual(
		daytime.map(({ label }) => label),
		["8:13", "10:43", "13:13", "15:43", "18:13"],
	);
	const overnight = boundaryTicks({ start: ms("2026-12-31T23:59:50Z"), end: ms("2027-01-01T00:00:10Z") }, 2, utc);
	assert.match(overnight[0]!.label, /31 Dec 2026.*23:59:50/);
	assert.match(overnight[1]!.label, /1 Jan 2027.*0:00:00/);
	const days = boundaryTicks({ start: ms("2026-12-26T14:00:00Z"), end: ms("2027-01-03T02:00:00Z") }, 32, {
		locale: "de-DE",
		timeZone: "America/New_York",
	});
	assert.match(days[0]!.label, /26\. Dez\. 2026/);
	assert.match(days.at(-1)!.label, /2\. Jan\. 2027/);
	const shown = fitBoundaryTicks(
		days,
		days.map(() => 90),
		1200,
	).map((index) => days[index]?.label);
	assert.equal(shown.length, new Set(shown).size, "date-only ticks must not repeat a date");
});

it("distinguishes a repeated local clock reading at a DST fold and does not invent times in the spring gap", () => {
	const ny = { locale: "en-GB", timeZone: "America/New_York" };
	const fold = { start: ms("2026-11-01T05:30:00Z"), end: ms("2026-11-01T06:30:00Z") };
	const ticks = boundaryTicks(fold, 4, ny);
	assert.match(ticks[0]!.label, /01:30.*GMT-4/);
	assert.match(ticks[4]!.label, /01:30.*GMT-5/);
	assert.match(binTimeFormatter(ny)(fold.start, fold.end), /1:30:00 GMT-4.*1:30:00 GMT-5/);
	const spring = boundaryTicks({ start: ms("2026-03-08T06:30:00Z"), end: ms("2026-03-08T07:30:00Z") }, 2, ny);
	assert.deepEqual(
		spring.map(({ label }) => label),
		["01:30 GMT-5", "03:00 GMT-4", "03:30 GMT-4"],
	);
});
