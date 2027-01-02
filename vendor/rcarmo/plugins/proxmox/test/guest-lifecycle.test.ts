import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { advanceGuestEpoch, type Epoch, guestEpoch, lifecycleGuest } from "../guest-lifecycle.ts";

it("fences identity-changing lifecycle requests before dispatch, but not reads or normal QGA work", () => {
	for (const path of [
		"/nodes/n1/qemu/117/snapshot/test/rollback",
		"/nodes/n1/lxc/117/snapshot/test/rollback",
		"/nodes/n1/qemu/117/migrate",
		"/nodes/n1/qemu/117/template",
		"/nodes/n1/qemu/117/status/reboot",
		"/nodes/n1/qemu/117/status/shutdown",
		"/nodes/n1/lxc/117/status/stop",
		"/nodes/n1/qemu/%31%31%37/status/reset/",
	]) {
		assert.equal(lifecycleGuest("POST", path, undefined), 117);
		assert.equal(lifecycleGuest("GET", path, undefined), undefined);
	}
	assert.equal(lifecycleGuest("POST", "/nodes/n1/qemu", { vmid: 117, archive: "fixture" }), 117);
	assert.equal(lifecycleGuest("POST", "/nodes/n1/lxc", { vmid: "117", restore: 1 }), 117);
	assert.equal(lifecycleGuest("PUT", "/nodes/n1/qemu/117/config", { template: 1 }), 117);
	assert.equal(lifecycleGuest("DELETE", "/nodes/n1/qemu/117", undefined), 117);
	assert.equal(lifecycleGuest("POST", "/nodes/n1/qemu/117/agent/exec", undefined), undefined);
	assert.equal(lifecycleGuest("POST", "/nodes/n1/qemu/117/status/start", undefined), undefined);
	assert.equal(lifecycleGuest("PUT", "/nodes/n1/qemu/117/config", { memory: 512 }), undefined);
});

it("stores a guest-specific fence and never revives older pins when the ledger reaches its bound", () => {
	let epoch: Epoch = { era: null, slots: [] };
	const pin = randomUUID();
	epoch = advanceGuestEpoch(epoch, 117, pin);
	assert.equal(guestEpoch(epoch, 117), pin);
	assert.equal(guestEpoch(epoch, 118), null);
	for (let vmid = 200; vmid < 456; vmid++) epoch = advanceGuestEpoch(epoch, vmid, randomUUID());
	assert.ok(epoch.era);
	assert.ok(epoch.slots.length <= 256);
	assert.notEqual(guestEpoch(epoch, 117), pin);
	assert.notEqual(guestEpoch(epoch, 118), null);
});
