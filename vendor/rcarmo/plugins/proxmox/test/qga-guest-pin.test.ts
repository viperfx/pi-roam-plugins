import assert from "node:assert/strict";
import { it } from "node:test";
import { setProxmoxTransportForTests } from "../client.ts";
import { inspectQgaGuest, qgaAgentEnabled, sameQgaGuest } from "../qga-guest-pin.server.ts";

const auth = {
	baseUrl: "https://pve.example.invalid:8006/api2/json",
	tokenId: "fixture@pve!standin",
	secret: "fake-not-a-real-credential-00000000",
	allowInsecureTls: false,
	readOnly: false,
	allowDestructive: true,
};
const guest = { type: "qemu", vmid: 117, name: "Fixture", node: "pve1" } as const;
const registered = { ...guest, status: "running", uid: "abcdefghijklmnopqrst", rtime: 1_800_000_000_001 };
const signal = new AbortController().signal;

it("uses a verified UID/rtime or the older-PVE host PID without relaxing the running VM or agent checks", async (test) => {
	let rows: unknown = [registered];
	let config: unknown = { agent: "1,type=virtio" };
	let status: unknown = { status: "running", qmpstatus: "running", pid: 4321 };
	const requests: string[] = [];
	setProxmoxTransportForTests(async (req) => {
		const url = new URL(req.url);
		requests.push(`${req.method} ${url.pathname}${url.search}`);
		const data = url.pathname.endsWith("/resources") ? rows : url.pathname.endsWith("/config") ? config : status;
		return { status: 200, bodyText: JSON.stringify({ data }) };
	});
	test.after(() => setProxmoxTransportForTests(null));
	const pin = await inspectQgaGuest(auth, guest, signal);
	assert.deepEqual(pin, { registration: { uid: registered.uid, rtime: registered.rtime }, hostPid: 4321 });
	assert.deepEqual(requests, [
		"GET /api2/json/cluster/resources?type=vm",
		"GET /api2/json/nodes/pve1/qemu/117/config?current=1",
		"GET /api2/json/nodes/pve1/qemu/117/status/current",
	]);
	rows = [{ ...guest, status: "running" }];
	assert.deepEqual(await inspectQgaGuest(auth, guest, signal), { registration: null, hostPid: 4321 });
	assert.equal(sameQgaGuest(pin, { registration: null, hostPid: 4321 }), false);
	assert.equal(sameQgaGuest(pin, { ...pin, hostPid: 4322 }), false);
	assert.equal(
		sameQgaGuest(pin, { ...pin, registration: { ...pin.registration!, rtime: registered.rtime + 1 } }),
		false,
	);
	for (const unsafe of [
		[{ ...registered, rtime: undefined }],
		[{ ...registered, status: "stopped" }],
		[{ ...registered, node: "pve2" }],
		[registered, { ...registered, vmid: 118 }],
		[{ ...registered, lock: "rollback" }],
	]) {
		rows = unsafe;
		await assert.rejects(inspectQgaGuest(auth, guest, signal), /could not be verified/);
	}
	rows = [registered];
	config = { agent: "enabled=0,type=virtio" };
	await assert.rejects(inspectQgaGuest(auth, guest, signal), /could not be verified/);
	config = { agent: 1 };
	status = { status: "running", qmpstatus: "paused", pid: 4321 };
	await assert.rejects(inspectQgaGuest(auth, guest, signal), /could not be verified/);
	const count = requests.length;
	await assert.rejects(
		inspectQgaGuest({ ...auth, baseUrl: "http://pve.example.invalid", allowInsecureTls: true }, guest, signal),
		/could not be verified/,
	);
	await assert.rejects(inspectQgaGuest(auth, { ...guest, type: "lxc" }, signal), /could not be verified/);
	assert.equal(requests.length, count);
	assert.ok(requests.every((req) => req.startsWith("GET ")));
});

it("requires an explicit, unambiguous enabled agent property", () => {
	for (const field of [
		true,
		1,
		"1",
		"1,type=virtio",
		"enabled=1,freeze-fs-on-backup=0",
		"1,sync-time-on-resume=0",
		"1,sync-time-on-resume=1",
	])
		assert.equal(qgaAgentEnabled(field), true);
	for (const field of [
		0,
		false,
		"0",
		"type=virtio",
		"1,enabled=0",
		"enabled=1,unknown=1",
		"1,type=wrong",
		{},
		"1,1",
		"1,sync-time-on-resume=2",
	])
		assert.equal(qgaAgentEnabled(field), false);
});
