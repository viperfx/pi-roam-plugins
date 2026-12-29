import assert from "node:assert/strict";
import { it } from "node:test";
import {
	assertCronDatePossible,
	isInQuietHours,
	nextCronFireMs,
	parseCronExpression,
} from "../../../shared/cron/cron.ts";

it("uses bare stars for cron day wildcards and combines restricted days with OR inside the month", () => {
	const parsed = parseCronExpression("*/15 9-17 * * 1-5");
	assert.equal(parsed.minutes.size, 4);
	assert.equal(parsed.hours.has(9), true);
	assert.equal(parsed.daysOfWeek.has(0), false);
	assert.equal(parseCronExpression("0 0 */1 * 1").domWildcard, false);

	assert.equal(nextCronFireMs("0 0 31 4 1", "UTC", Date.parse("2027-03-30Z")), Date.parse("2027-04-05Z"));
	assert.equal(nextCronFireMs("0 0 10 4 1", "UTC", Date.parse("2027-04-05Z")), Date.parse("2027-04-10Z"));
	assert.equal(nextCronFireMs("0 0 * 4 1", "UTC", Date.parse("2027-04-05Z")), Date.parse("2027-04-12Z"));
});

it("evaluates quiet hours at epoch minutes, with a quiet start and an open end", () => {
	const lateUtc = Date.parse("2026-12-24T23:30:00Z");
	const quiet = { start: "23:00", end: "07:00" };
	assert.equal(isInQuietHours(Date.parse("2026-12-24T23:00:00Z"), "UTC", quiet), true);
	assert.equal(isInQuietHours(Date.parse("2026-12-25T07:00:00Z"), "UTC", quiet), false);
	assert.equal(nextCronFireMs("0 * * * *", "UTC", lateUtc, quiet), Date.parse("2026-12-25T07:00:00Z"));
	assert.equal(nextCronFireMs("* * * * *", "UTC", lateUtc, { start: "23:00", end: "23:00" }), lateUtc + 60_000);
	assert.equal(nextCronFireMs("* * * * *", "UTC", lateUtc - 1), lateUtc);
});

it("fires only the first New York copy of a repeated minute and skips missing wall minutes", () => {
	const zone = "America/New_York";
	assert.equal(
		nextCronFireMs("10 1 * * *", zone, Date.parse("2026-11-01T05:10:00Z")),
		Date.parse("2026-11-02T06:10:00Z"),
	);
	assert.equal(
		nextCronFireMs("30 2 * * *", zone, Date.parse("2026-03-08T06:30:00Z")),
		Date.parse("2026-03-09T06:30:00Z"),
	);
	// A quiet window applies to both copies; the only permissible minutes before 02:50 already passed.
	assert.equal(
		nextCronFireMs("* * * * *", zone, Date.parse("2026-11-01T05:58:59.999Z"), { start: "01:10", end: "02:50" }),
		Date.parse("2026-11-01T07:50:00Z"),
	);
});

it("fences both half-hour changes on Lord Howe, including a narrow opening after the spring shift", () => {
	const zone = "Australia/Lord_Howe";
	assert.equal(
		nextCronFireMs("45 1 * * *", zone, Date.parse("2026-04-04T14:45:00Z")),
		Date.parse("2026-04-05T15:15:00Z"),
	);
	assert.equal(
		nextCronFireMs("10 2 * * *", zone, Date.parse("2026-10-03T15:25:00Z")),
		Date.parse("2026-10-04T15:10:00Z"),
	);
	assert.equal(
		nextCronFireMs("* * * * *", zone, Date.parse("2026-10-03T15:24:59.999Z"), { start: "02:40", end: "02:35" }),
		Date.parse("2026-10-03T15:35:00Z"),
	);
});

it("does not skip Caracas's opening minute when the clock jumps from 02:29 to 03:00", () => {
	const zone = "America/Caracas";
	const after = Date.parse("2016-05-01T06:58:59.999Z");
	const transition = Date.parse("2016-05-01T07:00:00Z");
	// The previous hour-mismatch and minute-mismatch shortcuts both skipped 03:00.
	assert.equal(nextCronFireMs("0 3 * * *", zone, after), transition);
	assert.equal(nextCronFireMs("0 2,3 * * *", zone, after), transition);
});

it("fences day jumps and rounds a historical sub-minute transition up to the epoch-minute grid", () => {
	assert.equal(
		nextCronFireMs("15 0 * * *", "Pacific/Apia", Date.parse("2011-12-30T09:30:00Z")),
		Date.parse("2011-12-30T10:15:00Z"),
	);
	assert.equal(
		nextCronFireMs("45 0 * * *", "Africa/Monrovia", Date.parse("1972-01-07T00:40:00Z")),
		Date.parse("1972-01-07T00:45:00Z"),
	);
	assert.equal(
		nextCronFireMs("0 0 * * *", "Africa/Monrovia", Date.parse("1972-01-06T00:44:00Z")),
		Date.parse("1972-01-06T00:45:00Z"),
	);
});

it("bounds the century search and preflights impossible dates or fully covered times without walking", (test) => {
	const zonedParts = test.mock.method(Intl.DateTimeFormat.prototype, "formatToParts");
	const after = Date.parse("2096-03-01T00:00:00Z");
	assert.equal(
		nextCronFireMs("0 0 29 2 *", "UTC", Date.parse("2027-03-01T00:00:00Z")),
		Date.parse("2028-02-29T00:00:00Z"),
	);
	assert.equal(nextCronFireMs("0 0 29 2 *", "UTC", after), Date.parse("2104-02-29T00:00:00Z"));
	assert.ok(zonedParts.mock.callCount() < 3_300, "search checks calendar days, not every epoch minute");
	zonedParts.mock.resetCalls();
	assert.equal(nextCronFireMs("0 0 31 4 *", "UTC", after), null);
	assert.equal(nextCronFireMs("0 0 * * *", "UTC", after, { start: "23:00", end: "07:00" }), null);
	assert.equal(zonedParts.mock.callCount(), 0);
	for (const impossible of ["0 0 31 4 *", "0 0 30 2 *", "0 0 31 4,6,9,11 *"])
		assert.throws(() => assertCronDatePossible(impossible), /day of month does not exist/);
	assertCronDatePossible("0 0 29 2 *");
	assertCronDatePossible("0 0 31 4 1");
});

it("rejects invalid search instants without entering the walk and stops at the representable edge", () => {
	for (const value of [NaN, Infinity, -Infinity, 8.64e15 + 1, -(8.64e15 + 1)]) {
		assert.throws(() => nextCronFireMs("* * * * *", "UTC", value), /finite, representable/);
	}
	assert.equal(nextCronFireMs("* * * * *", "UTC", 8.64e15 - 1), 8.64e15);
	assert.equal(nextCronFireMs("* * * * *", "UTC", 8.64e15), null);
});
