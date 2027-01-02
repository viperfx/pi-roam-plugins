import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT, ANN, guide } from "./fixtures.ts";
import { sentence } from "./guide-text.ts";
import type { GuideState } from "./guided.ts";
import { PREVIEW_LABELS as labels } from "./labels.ts";

const state = (more: Partial<GuideState<unknown>>): GuideState<unknown> => ({
	offer: undefined,
	following: undefined,
	back: undefined,
	status: undefined,
	...more,
});

test("the status line names who and what, says when an edit held the view still, and what became of the last jump", () => {
	assert.equal(sentence(state({}), labels), "");
	assert.equal(
		sentence(state({ offer: { guide: guide(AGENT, 1, { label: "Billing" }) } }), labels),
		"Pi wants to show you Billing",
	);
	assert.match(
		sentence(state({ offer: { guide: guide(ANN, 1), reason: "editing" } }), labels),
		/stayed where it is while you edit/,
	);
	assert.equal(sentence(state({ following: ANN }), labels), "Following Ann");
	assert.equal(sentence(state({ back: { by: ANN, guideId: "x" } }), labels), "Ann moved your view");
	assert.equal(sentence(state({ status: { kind: "invalid", guideId: "x" } }), labels), "That place is gone");
	assert.match(sentence(state({ status: { kind: "unavailable", guideId: "x" } }), labels), /no longer there/);
	assert.equal(sentence(state({ status: { kind: "returned", guideId: "x" } }), labels), "Back where you were");
});
