import assert from "node:assert/strict";
import { it } from "node:test";
import { createSavedConnectionGate } from "../../../shared/saved-connection/guard.server.ts";
import type { ProxmoxLowLevelRequest } from "../client.ts";
import { decodeQgaFrame, qgaTransport } from "../qga-transport.server.ts";

const auth = {
	baseUrl: "https://pve.example.invalid:8006/api2/json",
	tokenId: "fixture@pve!standin",
	secret: "fake-not-a-real-credential-00000000",
	allowInsecureTls: false,
	readOnly: false,
	allowDestructive: true,
};
const target = { node: "fixture-node", vmid: 117 };
const argv = ["/usr/sbin/runuser", "-u", "fixture", "--", "/bin/true"];
const inert = new AbortController().signal;
const changed = new Error("saved connection changed");
const newGate = () =>
	createSavedConnectionGate<string, string>(
		(a, b) => a === b,
		() => changed,
	);
const saved = async () => "saved";
const payload = (data: unknown) => ({ status: 200, bodyText: JSON.stringify({ data }) });

it("uses only QGA exec and exec-status, with ASCII stdin frames and no heuristic output decoding", async () => {
	const requests: ProxmoxLowLevelRequest[] = [];
	const approvals: string[] = [];
	const bytes = Buffer.from([0x00, 0xff, 0xe9, 0x0a]);
	const frame = bytes.toString("base64");
	const gate = newGate();
	await gate.run("cluster", undefined, saved, saved, async (_source, guard) => {
		const transport = qgaTransport(
			auth,
			target,
			guard.dispatch,
			async () => {
				approvals.push("approve");
			},
			async (req) => {
				requests.push(req);
				if (req.method === "POST") return payload({ pid: 123 });
				if (requests.length === 2) return payload({ exited: 0 });
				return payload({ exited: 1, exitcode: 0, "out-data": frame, "err-data": "YWJj" });
			},
		);
		const pid = await transport.start(argv, frame, guard.signal, () => approvals.push("sent"));
		assert.equal(pid, 123);
		assert.deepEqual(await transport.status(pid, guard.signal), { exited: false });
		const status = await transport.status(pid, guard.signal);
		assert.deepEqual(status, { exited: true, exitCode: 0, signal: null, stdout: frame, stderr: "YWJj" });
		if (status.exited) assert.deepEqual(decodeQgaFrame(status.stdout, 4), bytes);
	});
	assert.deepEqual(approvals, ["approve", "sent", "approve", "approve"]);
	assert.deepEqual(
		requests.map((req) => [req.method, new URL(req.url).pathname, new URL(req.url).search]),
		[
			["POST", "/api2/json/nodes/fixture-node/qemu/117/agent/exec", ""],
			["GET", "/api2/json/nodes/fixture-node/qemu/117/agent/exec-status", "?pid=123"],
			["GET", "/api2/json/nodes/fixture-node/qemu/117/agent/exec-status", "?pid=123"],
		],
	);
	assert.equal(
		requests.every((req) => !req.allowInsecureTls),
		true,
	);
	assert.deepEqual(JSON.parse(requests[0]!.body!), { command: argv, "input-data": frame });
	assert.throws(() => decodeQgaFrame("YQ", 1), /invalid guest agent response/);
	assert.throws(() => decodeQgaFrame("YQ==\n", 1), /invalid guest agent response/);
	assert.throws(() => decodeQgaFrame(frame, 3), /invalid guest agent response/);
});

it("refuses HTTP or read-only sources, unsafe targets and oversize inputs before outbound dispatch", async () => {
	const never = () => {
		throw new Error("unexpected dispatch");
	};
	for (const allowInsecureTls of [false, true])
		assert.throws(
			() => qgaTransport({ ...auth, baseUrl: "http://pve.example.invalid", allowInsecureTls }, target, never, never),
			/requires HTTPS/,
		);
	for (const unsafe of [{ readOnly: true }, { allowDestructive: false }])
		assert.throws(() => qgaTransport({ ...auth, ...unsafe }, target, never, never), /cluster mutations/);
	for (const unsafe of [{ node: "../other-node" }, { vmid: Number.NaN }, { vmid: 99 }])
		assert.throws(() => qgaTransport(auth, { ...target, ...unsafe }, never, never), /invalid guest agent response/);
	const transport = qgaTransport(auth, target, never, never);
	await assert.rejects(transport.start(argv, "A".repeat(65_537), inert, never), /command or input limits/);
	await assert.rejects(transport.start(argv, "\0", inert, never), /command or input limits/);
	await assert.rejects(transport.start(["sh"], "", inert, never), /command or input limits/);
	await assert.rejects(transport.status(-1, inert), /invalid guest agent response/);
});

it("does not start after cancelled or refused approval and never retries a sent mutation", async () => {
	const gate = newGate();
	const caller = new AbortController();
	const approval = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	const cancelled = new Error("operator cancelled");
	let sent = 0;
	const noRequest = async () => {
		sent++;
		return payload({ pid: 1 });
	};
	const pending = gate.run("cluster", caller.signal, saved, saved, (_source, guard) =>
		qgaTransport(
			auth,
			target,
			guard.dispatch,
			async () => {
				waiting.resolve();
				await approval.promise;
			},
			noRequest,
		).start(argv, "", guard.signal, () => {}),
	);
	const refused = assert.rejects(pending, (error) => error === cancelled);
	try {
		await waiting.promise;
		caller.abort(cancelled);
		assert.equal(await gate.edit("cluster", undefined, async () => "next edit"), "next edit");
		await refused;
	} finally {
		approval.resolve();
		await refused;
	}
	await assert.rejects(
		gate.run("cluster", undefined, saved, saved, (_source, guard) =>
			qgaTransport(
				auth,
				target,
				guard.dispatch,
				async () => {
					throw new Error("owner authority revoked");
				},
				noRequest,
			).start(argv, "", guard.signal, () => {}),
		),
		/owner authority revoked/,
	);
	assert.equal(sent, 0);
	await assert.rejects(
		gate.run("cluster", undefined, saved, saved, (_source, guard) =>
			qgaTransport(
				auth,
				target,
				guard.dispatch,
				async () => {},
				async () => {
					sent++;
					throw Object.assign(new Error("synthetic upstream message must not escape"), { code: "ECONNRESET" });
				},
			).start(argv, "", guard.signal, () => {}),
		),
		/HTTP request failed before a response/,
	);
	assert.equal(sent, 1);
});

it("refuses malformed and truncated responses without revealing their payloads", async () => {
	const gate = newGate();
	await gate.run("cluster", undefined, saved, saved, async (_source, guard) => {
		let data: unknown = { pid: "7" };
		const transport = qgaTransport(
			auth,
			target,
			guard.dispatch,
			async () => {},
			async () => payload(data),
		);
		await assert.rejects(
			transport.start(argv, "", guard.signal, () => {}),
			/invalid guest agent response/,
		);
		for (const unsafe of [
			{ exited: "1" },
			{ exited: true, exitcode: 0, signal: 9 },
			{ exited: true, exitcode: 0, "out-data": [] },
		]) {
			data = unsafe;
			await assert.rejects(transport.status(1, guard.signal), /invalid guest agent response/);
		}
		data = { exited: 1, exitcode: 0, "out-truncated": 1, "out-data": "synthetic private output" };
		await assert.rejects(transport.status(1, guard.signal), { message: "The guest agent truncated its result." });
	});
});
