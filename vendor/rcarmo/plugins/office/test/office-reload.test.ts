import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { BROWSER_SKIP, hotSwapProbe } from "@earendil-works/pi-roam/v1/testing";
import { server } from "./office.node.ts";

it("releases Office web generations after two applies", { skip: BROWSER_SKIP, timeout: 100_000 }, async (test) => {
	const { options, close } = await server();
	test.after(close);
	const report = await hotSwapProbe(
		{ lane: "together", ...options, applies: 2 },
		withAbortSignal(test.signal, BACKGROUND_CONTEXT),
	);
	assert.ok(report.marked.some((name) => name.endsWith("/office/web")));
	assert.equal(report.applyFailures.length, 0, report.text);
	assert.equal(report.retained.length, 0, report.text);
});
