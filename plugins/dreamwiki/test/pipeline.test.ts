// The deterministic pipeline: grouping (by project, then session), the fallback digest, the day window, and the dated
// note builder. Pure, so no SQLite, model, or clock is involved.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	buildConsolidationSection,
	buildDigest,
	buildNote,
	buildSources,
	consolidationDayFor,
	consolidationHeading,
	dayOf,
	dayWindow,
	groupByProject,
	groupBySession,
	JOURNAL_TZ,
	noteNameFor,
	OTHER_PROJECT,
	type ProjectGroup,
	type Signal,
	sessionCount,
} from "../src/pipeline.ts";

const sig = (session: string, excerpt: string, timestampMs: number): Signal => ({ session, excerpt, timestampMs });

/** A project map for the grouping tests. */
const map = (entries: Record<string, string | null>): Map<string, string | null> => new Map(Object.entries(entries));

it("derives the America/Toronto day and its window", () => {
	assert.equal(JOURNAL_TZ, "America/Toronto");
	// Midday UTC is the same calendar day in Toronto (EST, UTC-5).
	assert.equal(dayOf(Date.parse("2025-01-05T17:00:00Z")), "2025-01-05");
	// A late-evening-UTC instant belongs to the *previous* Toronto day, where UTC would say the next day.
	assert.equal(dayOf(Date.parse("2025-01-06T02:00:00Z")), "2025-01-05"); // 21:00 Toronto on the 5th
	// A winter day: midnight Toronto (EST) is 05:00 UTC, the day is a full 24h.
	const w = dayWindow("2025-01-05");
	assert.equal(w.startMs, Date.parse("2025-01-05T05:00:00Z"));
	assert.equal(w.endMs, Date.parse("2025-01-06T05:00:00Z"));
	assert.equal(w.endMs - w.startMs, 86_400_000);
	assert.throws(() => dayWindow("not-a-day"));
});

it("computes DST-adjusted windows for America/Toronto", () => {
	// Spring forward: 2025-03-09, clocks jump 02:00 EST -> 03:00 EDT. Midnight EST = 05:00 UTC, next midnight EDT =
	// 04:00 UTC, so the day is only 23h long.
	const spring = dayWindow("2025-03-09");
	assert.equal(spring.startMs, Date.parse("2025-03-09T05:00:00Z"));
	assert.equal(spring.endMs, Date.parse("2025-03-10T04:00:00Z"));
	assert.equal(spring.endMs - spring.startMs, 23 * 3_600_000);
	// Fall back: 2025-11-02, clocks fall 02:00 EDT -> 01:00 EST. Midnight EDT = 04:00 UTC, next midnight EST = 05:00
	// UTC, so the day is 25h long.
	const fall = dayWindow("2025-11-02");
	assert.equal(fall.startMs, Date.parse("2025-11-02T04:00:00Z"));
	assert.equal(fall.endMs, Date.parse("2025-11-03T05:00:00Z"));
	assert.equal(fall.endMs - fall.startMs, 25 * 3_600_000);
	// An instant inside the repeated 01:00-02:00 EDT/EST hour still resolves to 2025-11-02.
	assert.equal(dayOf(Date.parse("2025-11-02T05:30:00Z")), "2025-11-02");
});

it("names the journal note by day, matching the wiki convention", () => {
	assert.equal(noteNameFor("2025-01-05"), "journal-2025-01-05");
});

it("picks the consolidation day in America/Toronto, counting 00:00–05:00 as the previous day", () => {
	// The reported bug: a run at 10:24 PM Toronto on 2026-12-29 is 03:24 UTC on 2026-12-30. It must file under the
	// Toronto day it belongs to (the 29th), not the UTC day (the 30th). 22:24 is outside the small-hours window.
	const lateEvening = Date.parse("2026-12-30T03:24:00Z");
	assert.equal(consolidationDayFor(lateEvening), "2026-12-29");
	assert.equal(noteNameFor(consolidationDayFor(lateEvening)), "journal-2026-12-29");
	// A normal daytime run files under that same Toronto day.
	assert.equal(consolidationDayFor(Date.parse("2026-06-15T18:00:00Z")), "2026-06-15"); // 14:00 Toronto (EDT)
	// A small-hours run (00:00–05:00 Toronto) counts as the previous day: 02:00 Toronto on 2026-12-30 -> the 29th.
	assert.equal(consolidationDayFor(Date.parse("2026-12-30T07:00:00Z")), "2026-12-29");
	// 04:00 Toronto is still in the window; 05:00 Toronto is the first hour of the new day.
	assert.equal(consolidationDayFor(Date.parse("2026-12-30T09:00:00Z")), "2026-12-29"); // 04:00 Toronto
	assert.equal(consolidationDayFor(Date.parse("2026-12-30T10:00:00Z")), "2026-12-30"); // 05:00 Toronto
});

it("applies the previous-day rule DST-safely across the spring-forward boundary", () => {
	// 2025-03-09 springs forward: 02:00 EST -> 03:00 EDT. A 01:30 EST run (06:30 UTC) is in the small-hours window and
	// files under the previous day; the step-back must not land on a non-existent local time.
	assert.equal(consolidationDayFor(Date.parse("2025-03-09T06:30:00Z")), "2025-03-08"); // 01:30 EST on the 9th
	// Just after the fall-back repeated hour: 2025-11-02, 04:30 EST (09:30 UTC) is still < 05:00 -> the previous day.
	assert.equal(consolidationDayFor(Date.parse("2025-11-02T09:30:00Z")), "2025-11-01"); // 04:30 EST on the 2nd
});

it("groups signals by session in first-seen order, skipping blank excerpts", () => {
	const groups = groupBySession([
		sig("s1", "first", 1),
		sig("s2", "other", 2),
		sig("s1", "  second  ", 3),
		sig("s1", "   ", 4),
	]);
	assert.deepEqual([...groups.keys()], ["s1", "s2"]);
	assert.deepEqual(groups.get("s1"), ["first", "second"]);
	assert.deepEqual(groups.get("s2"), ["other"]);
});

it("groups signals by project then session, in first-seen order", () => {
	const groups = groupByProject(
		[sig("s1", "a1", 1), sig("s2", "b1", 2), sig("s1", "a2", 3), sig("s3", "a3", 4)],
		map({ s1: "Alpha", s2: "Beta", s3: "Alpha" }),
	);
	assert.deepEqual(
		groups.map((g) => g.project),
		["Alpha", "Beta"],
	);
	const alpha = groups[0]!;
	assert.deepEqual([...alpha.sessions.keys()], ["s1", "s3"]);
	assert.deepEqual(alpha.sessions.get("s1"), ["a1", "a2"]);
	assert.deepEqual(alpha.sessions.get("s3"), ["a3"]);
	assert.equal(sessionCount(groups), 3);
});

it("buckets sessions with no (null/blank/absent) project under Other, always last", () => {
	const groups = groupByProject(
		[
			sig("scratch", "x", 1), // no map entry -> Other
			sig("s1", "y", 2), // mapped -> Alpha
			sig("blank", "z", 3), // blank -> Other
			sig("nullp", "w", 4), // null -> Other
		],
		map({ s1: "Alpha", blank: "   ", nullp: null }),
	);
	assert.deepEqual(
		groups.map((g) => g.project),
		["Alpha", OTHER_PROJECT],
	);
	const other = groups.at(-1)!;
	assert.deepEqual([...other.sessions.keys()], ["scratch", "blank", "nullp"]);
});

it("builds a deterministic digest with a section per project and the latest 3 excerpts per session", () => {
	const groups = groupByProject(
		[sig("sA", "a1", 1), sig("sA", "a2", 2), sig("sA", "a3", 3), sig("sA", "a4", 4), sig("sB", "b1", 5)],
		map({ sA: "Alpha", sB: "Alpha" }),
	);
	const digest = buildDigest(groups);
	assert.match(digest, /### Alpha/);
	assert.doesNotMatch(digest, /### Session/); // sessions are no longer the digest's headings
	assert.doesNotMatch(digest, /a1/); // only the latest 3 of sA are shown
	assert.match(digest, /- a2\n- a3\n- a4\n- b1/);
});

it("digests an empty day to a clear marker", () => {
	assert.match(buildDigest([]), /No new session activity/);
});

it("builds a sources section listing each session with its project and signal count", () => {
	const groups = groupByProject(
		[sig("s1", "x", 1), sig("s1", "y", 2), sig("s2", "z", 3)],
		map({ s1: "Alpha", s2: null }),
	);
	const sources = buildSources(groups);
	assert.match(sources, /- Session `s1` \(Alpha\) \u2014 2 signals/);
	assert.match(sources, /- Session `s2` \(Other\) \u2014 1 signal\b/);
});

const oneSignal = (project: string | null): ProjectGroup[] =>
	groupByProject([sig("s1", "did a thing", 1)], map({ s1: project }));

it("builds a dated note with title, provenance, project subsection and sources (deterministic, no model)", () => {
	const groups = oneSignal("Pi Roam Plugins");
	const note = buildNote({
		dayIso: "2025-01-05",
		projectGroups: groups,
		body: buildDigest(groups),
		generatedAtMs: Date.parse("2025-01-06T03:00:12Z"),
		signalsCount: 1,
		modelName: null,
	});
	// YAML frontmatter typing it as a Journal, dated by the bare America/Toronto calendar day (no UTC instant).
	assert.match(note, /^---\ntype: Journal\ndate: 2025-01-05\n---\n/);
	assert.doesNotMatch(note, /date: 2025-01-05T/); // never a UTC-stamped instant
	// Plain-space H1 title (NOT an em-dash), matching the wiki convention.
	assert.match(note, /\n# Journal 2025-01-05\n/);
	assert.doesNotMatch(note, /# Journal \u2014/);
	assert.match(
		note,
		/Consolidated by viperfx\.dreamwiki \(Memory\) at 2025-01-06T03:00:12\.000Z from 1 signal across 1 session in 1 project; deterministic digest \(no model\)\./,
	);
	// Source-labelled section heading matching the Grok bots' `## <source> (<origin>)` convention.
	assert.match(note, /\n## Dream Wiki \(Roam\)\n/);
	assert.doesNotMatch(note, /Dream Wiki Memory/);
	// The project subsection, not a per-session heading.
	assert.match(note, /### Pi Roam Plugins/);
	assert.doesNotMatch(note, /### Session/);
	assert.match(note, /## Sources/);
});

it("builds a consolidation section (append form) with no frontmatter or H1 title", () => {
	const groups = oneSignal("Alpha");
	const section = buildConsolidationSection({
		dayIso: "2025-01-05",
		projectGroups: groups,
		body: buildDigest(groups),
		generatedAtMs: Date.parse("2025-01-06T03:00:12Z"),
		signalsCount: 1,
		modelName: null,
	});
	// The append form must NOT carry frontmatter or an H1 title, so the existing note's are preserved.
	assert.doesNotMatch(section, /^---/);
	assert.doesNotMatch(section, /type: Journal/);
	assert.doesNotMatch(section, /# Journal/);
	// It starts with the source-labelled consolidation heading.
	assert.match(section, /^## Dream Wiki \(Roam\)\n/);
	assert.equal(consolidationHeading(), "## Dream Wiki (Roam)");
});

it("counts sessions and projects in the provenance line when synthesized", () => {
	const groups = groupByProject(
		[sig("s1", "x", 1), sig("s2", "y", 2), sig("s3", "z", 3)],
		map({ s1: "Alpha", s2: "Beta", s3: null }),
	);
	const note = buildNote({
		dayIso: "2025-01-05",
		projectGroups: groups,
		body: "### Alpha\n- synthesized bullet",
		generatedAtMs: Date.parse("2025-01-06T03:00:00Z"),
		signalsCount: 3,
		modelName: "claude-haiku-4-5",
	});
	assert.match(note, /^---\ntype: Journal\ndate: 2025-01-05\n---\n/);
	assert.match(note, /\n# Journal 2025-01-05\n/);
	assert.match(note, /from 3 signals across 3 sessions in 3 projects; synthesized with claude-haiku-4-5\./);
	assert.match(note, /### Alpha\n- synthesized bullet/);
});
