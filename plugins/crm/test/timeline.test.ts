import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { escapeHtml, renderTimeline, safeJson, validateSnapshot } from "../timeline-render.ts";

const snapshot = {
	title: "CRM interactions <review>",
	subtitle: "Email, meetings, reviews and consulting",
	generatedAt: "2026-08-30T18:00:00Z",
	timezone: "Europe/Lisbon",
	threads: [
		{
			id: "job-13",
			title: "Executive search — Example Firm",
			kind: "job",
			context: "Ricky Example",
			status: "conversation scheduled",
			events: [
				{
					id: "crm-562",
					occurredAt: "2026-08-27T19:43:25Z",
					direction: "out",
					type: "email",
					actor: "Jamie Example",
					summary: "Introduction sent",
					source: "crm",
					sourceId: 562,
				},
				{
					id: "calendar-7",
					occurredAt: "2026-09-07T16:00:00Z",
					direction: "neutral",
					type: "meeting",
					actor: "Jamie Example + Riley Example",
					summary: "Conversation",
					source: "calendar",
				},
			],
		},
		{
			id: "review-4",
			title: "Hardware review",
			kind: "review",
			events: [
				{
					id: "shipment-1",
					occurredAt: "2026-08-29T09:00:00Z",
					direction: "in",
					type: "shipment",
					actor: "Vendor",
					summary: "Sample dispatched",
					source: "user",
				},
			],
		},
		{
			id: "engagement-2",
			title: "Consulting engagement",
			kind: "engagement",
			events: [
				{
					id: "call-1",
					occurredAt: "2026-08-28T10:00:00Z",
					direction: "neutral",
					type: "call",
					actor: "Client",
					summary: "Scope call",
					source: "crm",
				},
			],
		},
		{
			id: "relationship-1",
			title: "Professional relationship",
			kind: "relationship",
			events: [
				{
					id: "note-1",
					occurredAt: "2026-08-27T10:00:00Z",
					direction: "neutral",
					type: "note",
					actor: "Jamie Example",
					summary: "Met at conference",
					source: "user",
				},
			],
		},
	],
};

describe("CRM interaction timeline renderer", () => {
	test("escapes HTML and script-closing input", () => {
		assert.equal(escapeHtml('<script>"'), "&lt;script&gt;&quot;");
		assert.equal(safeJson({ value: "</script>" }).includes("</script>"), false);
	});

	test("validates interaction kinds and unique event ids", () => {
		const normalized = validateSnapshot(snapshot);
		assert.deepEqual(
			normalized.threads.map((thread) => thread.kind),
			["job", "review", "engagement", "relationship"],
		);
		assert.throws(
			() => validateSnapshot({ ...snapshot, threads: [{ ...snapshot.threads[0], kind: "wrong" }] }),
			/invalid kind/,
		);
		assert.throws(() => validateSnapshot({ ...snapshot, timezone: "Moon/Base" }), /valid IANA timezone/);
		assert.throws(
			() =>
				validateSnapshot({
					...snapshot,
					threads: [snapshot.threads[0], { ...snapshot.threads[1], events: [snapshot.threads[0].events[0]] }],
				}),
			/duplicate event id/,
		);
	});

	test("sorts events chronologically", () => {
		const reversed = structuredClone(snapshot);
		reversed.threads[0].events.reverse();
		const normalized = validateSnapshot(reversed);
		assert.equal(normalized.threads[0]?.events[0]?.id, "crm-562");
	});

	test("renders a self-contained, searchable and non-mutating widget", () => {
		const html = renderTimeline(validateSnapshot(snapshot));
		assert.equal(html.includes("CRM interactions &lt;review&gt;"), true);
		assert.equal(html.includes("Search threads and summaries"), true);
		assert.equal(html.includes("Outgoing"), true);
		assert.equal(html.includes("Incoming"), true);
		assert.equal(html.includes("Activity"), true);
		assert.equal(html.includes('type="application/json"'), true);
		assert.equal(html.includes("raw message bodies and private meeting details omitted"), true);
		assert.equal(html.includes("pi.send"), false);
		assert.doesNotMatch(html, /https?:\/\/[^'"<]+\.js/);
	});
});
