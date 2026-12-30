// The deterministic pipeline: grouping, the fallback digest, the day window, and the dated note builder. Pure, so no
// SQLite, model, or clock is involved.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	buildConsolidationSection,
	buildDigest,
	buildNote,
	buildSources,
	consolidationHeading,
	dayOf,
	dayWindow,
	groupBySession,
	JOURNAL_TZ,
	noteNameFor,
	type Signal,
} from "../src/pipeline.ts";

const sig = (session: string, excerpt: string, timestampMs: number): Signal => ({ session, excerpt, timestampMs });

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

it("builds a deterministic digest with a section per session and the latest 3 excerpts", () => {
	const groups = groupBySession([
		sig("sessionAAA", "a1", 1),
		sig("sessionAAA", "a2", 2),
		sig("sessionAAA", "a3", 3),
		sig("sessionAAA", "a4", 4),
	]);
	const digest = buildDigest(groups);
	assert.match(digest, /### Session `sessionA` \(4 turn signals\)/);
	assert.doesNotMatch(digest, /a1/); // only the latest 3 are shown
	assert.match(digest, /- a2\n- a3\n- a4/);
});

it("digests an empty day to a clear marker", () => {
	assert.match(buildDigest(new Map()), /No new session activity/);
});

it("builds a sources section listing each session with its signal count", () => {
	const groups = groupBySession([sig("s1", "x", 1), sig("s1", "y", 2), sig("s2", "z", 3)]);
	const sources = buildSources(groups);
	assert.match(sources, /- Session `s1` — 2 signals/);
	assert.match(sources, /- Session `s2` — 1 signal\b/);
});

it("builds a dated note with title, provenance, body and sources (deterministic, no model)", () => {
	const groups = groupBySession([sig("s1", "did a thing", 1)]);
	const note = buildNote({
		dayIso: "2025-01-05",
		groups,
		body: buildDigest(groups),
		generatedAtMs: Date.parse("2025-01-06T03:00:12Z"),
		signalsCount: 1,
		modelName: null,
	});
	// YAML frontmatter typing it as a Journal, dated at ISO midnight UTC of the day.
	assert.match(note, /^---\ntype: Journal\ndate: 2025-01-05T00:00:00\.000Z\n---\n/);
	// Plain-space H1 title (NOT an em-dash), matching the wiki convention.
	assert.match(note, /\n# Journal 2025-01-05\n/);
	assert.doesNotMatch(note, /# Journal —/);
	assert.match(
		note,
		/Consolidated by viperfx\.dreamwiki \(Memory\) at 2025-01-06T03:00:12\.000Z from 1 signal across 1 session; deterministic digest \(no model\)\./,
	);
	// Source-labelled section heading matching the Grok bots' `## <source> (<origin>)` convention.
	assert.match(note, /\n## Dream Wiki \(Roam\)\n/);
	assert.doesNotMatch(note, /Dream Wiki Memory/);
	assert.match(note, /### Session `s1`/);
	assert.match(note, /## Sources/);
});

it("builds a consolidation section (append form) with no frontmatter or H1 title", () => {
	const groups = groupBySession([sig("s1", "did a thing", 1)]);
	const section = buildConsolidationSection({
		dayIso: "2025-01-05",
		groups,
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

it("notes the model in the provenance line when synthesized", () => {
	const groups = groupBySession([sig("s1", "x", 1), sig("s2", "y", 2)]);
	const note = buildNote({
		dayIso: "2025-01-05",
		groups,
		body: "## Theme\n- synthesized bullet",
		generatedAtMs: Date.parse("2025-01-06T03:00:00Z"),
		signalsCount: 2,
		modelName: "claude-haiku-4-5",
	});
	assert.match(note, /^---\ntype: Journal\ndate: 2025-01-05T00:00:00\.000Z\n---\n/);
	assert.match(note, /\n# Journal 2025-01-05\n/);
	assert.match(note, /from 2 signals across 2 sessions; synthesized with claude-haiku-4-5\./);
	assert.match(note, /## Theme\n- synthesized bullet/);
});
