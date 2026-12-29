import assert from "node:assert/strict";
import { it } from "node:test";
import { modelTokenTotal } from "../model-usage-number.ts";

it("uses compact token totals without abbreviating small counts or rounding up a lower bound", () => {
	const cases = [
		[0, "0"],
		[1, "1"],
		[999, "999"],
		[1000, "1K"],
		[1999, "1.9K"],
		[999_999, "999.9K"],
		[1_000_000, "1M"],
		[999_999_999, "999.9M"],
		[1_000_000_000, "1B"],
	] as const;
	for (const [tokens, display] of cases) assert.equal(modelTokenTotal(tokens, "en-US"), display);
});

it("uses the locale's decimal separator and compact suffix", () => {
	assert.match(modelTokenTotal(1_299_999, "de-DE"), /^1,2\s+Mio\.$/);
	assert.match(modelTokenTotal(1_299_999, "fr-FR"), /^1,2\s+M$/);
	assert.equal(modelTokenTotal(9999, "ja-JP"), "9999");
	assert.equal(modelTokenTotal(10_000, "ja-JP"), "1万");
});
