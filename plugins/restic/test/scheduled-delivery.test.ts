import assert from "node:assert/strict";
import { test } from "node:test";
import type { ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ScheduledDelivery } from "../scheduled-delivery.ts";

const thing = "fixture-thing" as ThingId;
const workspace = "fixture-workspace" as WorkspaceId;
const claim = { token: "token", thing, workspace };

test("closing an unclaimed delivery on caller cancellation fences late handler entry", async () => {
	const delivery = new ScheduledDelivery();
	const drain = delivery.offer(claim);
	assert.equal(delivery.take(claim.token, thing, "other workspace" as WorkspaceId), undefined);
	assert.equal(await drain("interrupted"), "interrupted");
	assert.equal(delivery.take(claim.token, thing, workspace), undefined);
});

test("caller cancellation cannot drain a claim until the owning handler finishes cleanup", async () => {
	const delivery = new ScheduledDelivery();
	const drain = delivery.offer(claim);
	const complete = delivery.take(claim.token, thing, workspace)!;
	assert.ok(complete);
	assert.equal(delivery.take(claim.token, thing, workspace), undefined);
	let outcome: string | undefined;
	const pending = drain("interrupted").then((value) => {
		outcome = value;
	});
	await Promise.resolve();
	assert.equal(outcome, undefined);
	assert.equal(delivery.take(claim.token, thing, workspace), undefined);
	complete("succeeded");
	await pending;
	assert.equal(outcome, "succeeded");
});
