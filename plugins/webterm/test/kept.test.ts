import assert from "node:assert/strict";
import { it } from "node:test";
import { WEBTERM_SCOPE } from "../contract.ts";
import { closeKeptTerminal } from "../kept.server.ts";

it("distinguishes a missing connector from an absent PTY on the resolved connector", async () => {
	const missingConnector = Object.assign(new Error("fixture connector unavailable"), { code: "ENOENT" });
	await assert.rejects(
		closeKeptTerminal("fixture", () => {
			throw missingConnector;
		}),
		(error) => error === missingConnector,
	);
	const calls: unknown[] = [];
	await closeKeptTerminal("fixture", () => ({
		async close(scope, id) {
			calls.push({ scope, id });
			throw Object.assign(new Error("fixture terminal absent"), { code: "ENOENT" });
		},
	}));
	assert.deepEqual(calls, [{ scope: WEBTERM_SCOPE, id: "fixture" }]);
});
