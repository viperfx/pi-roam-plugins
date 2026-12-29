// The citation helpers: the chip label, the agent-facing expansion, and finding a citation's offset to edit it.
import assert from "node:assert/strict";
import { it } from "node:test";
import { citationChip, citationLabel, offsetOfCitation } from "../citation.ts";
import { citationExpansionText, oneLine } from "../contract.ts";

const base = { cid: "c1", quote: "Social: activate all four?", comment: "", source: undefined };

it("labels a citation by its comment, else the quote's start", () => {
	assert.equal(citationLabel({ ...base, comment: "do this" }), "do this");
	assert.equal(citationLabel(base), "Social: activate all four?");
	assert.equal(citationLabel({ ...base, quote: "" }), "Citation");
});

it("cuts a long line to the limit with an ellipsis", () => {
	assert.equal(oneLine("one two three", 100), "one two three");
	assert.equal(oneLine("a".repeat(10), 5), "aaaaa…");
	assert.equal(oneLine("  spaced \n out  ", 100), "spaced out");
});

it("expands to a blockquote and the comment, or that there is none", () => {
	const withComment = citationExpansionText({ ...base, comment: "please expand" });
	assert.match(withComment, /> Social: activate all four\?/);
	assert.match(withComment, /Their comment on it: please expand/);
	assert.match(citationExpansionText(base), /They added no comment\./);
});

it("finds a citation chip's offset (a chip is one character, a string its length)", () => {
	const chip = citationChip(base);
	const value = ["hello ", chip, " world"];
	assert.equal(offsetOfCitation(value, "c1"), 6);
	assert.equal(offsetOfCitation(value, "nope"), -1);
	assert.equal(offsetOfCitation(["no chips here"], "c1"), -1);
});
