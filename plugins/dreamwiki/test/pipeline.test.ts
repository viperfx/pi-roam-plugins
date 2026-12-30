// The deterministic pipeline: grouping, the fallback digest, the day window, and the dated note builder. Pure, so no
// SQLite, model, or clock is involved.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	buildDigest,
	buildNote,
	buildSources,
	dayWindow,
	groupBySession,
	noteNameFor,
	type Signal,
	utcDayOf,
} from "../src/pipeline.ts";

const sig = (session: string, excerpt: string, timestampMs: number): Signal => ({ session, excerpt, timestampMs });

it("derives the UTC day and its window", () => {
	assert.equal(utcDayOf(Date.parse("2025-01-05T03:00:00Z")), "2025-01-05");
	const w = dayWindow("2025-01-05");
	assert.equal(w.startMs, Date.parse("2025-01-05T00:00:00Z"));
	assert.equal(w.endMs - w.startMs, 86_400_000);
	assert.throws(() => dayWindow("not-a-day"));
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
	assert.match(note, /^# Journal — 2025-01-05\n/);
	assert.match(
		note,
		/Consolidated by viperfx\.dreamwiki \(Memory\) at 2025-01-06T03:00:12\.000Z from 1 signal across 1 session; deterministic digest \(no model\)\./,
	);
	assert.match(note, /### Session `s1`/);
	assert.match(note, /## Sources/);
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
	assert.match(note, /from 2 signals across 2 sessions; synthesized with claude-haiku-4-5\./);
	assert.match(note, /## Theme\n- synthesized bullet/);
});
