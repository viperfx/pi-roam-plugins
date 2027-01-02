import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT, forbidden, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { createSavedConnectionGate } from "../../../shared/saved-connection/guard.server.ts";
import { setProxmoxTransportForTests } from "../client.ts";
import { messages } from "../contract.ts";
import { checkGuestReadinessAuthority, readGuestReadinessRegistration } from "../guest-readiness.server.ts";

const cluster = "synthetic cluster";
const guest = { type: "qemu", vmid: 117, node: "fixture-node", name: "Fixture VM" } as const;
const auth = {
	baseUrl: "https://pve.example.invalid:8006/api2/json",
	tokenId: "fixture@pve!standin",
	secret: "fake-not-a-real-credential-00000000",
	allowInsecureTls: false,
	readOnly: true,
	allowDestructive: false,
};
const newGate = () =>
	createSavedConnectionGate<string, string>(
		(a, b) => a === b,
		() => new Error("changed source"),
	);
const stored = async () => "source revision";

it("does not dispatch readiness after Edit is revoked while waiting for the saved-source queue", async (test) => {
	const requests: string[] = [];
	setProxmoxTransportForTests(async (req) => {
		requests.push(req.url);
		return { status: 200, bodyText: "{}" };
	});
	test.after(() => setProxmoxTransportForTests(null));
	const gate = newGate();
	const enqueued = Promise.withResolvers<void>();
	const releaseTurn = Promise.withResolvers<void>();
	let editable = true;
	const refusal = forbidden("No cluster Edit", { message: messages.message("guestReadinessAuthority") });
	const review = gate.run(cluster, undefined, stored, stored, (_record, guard) =>
		readGuestReadinessRegistration(
			auth,
			(start, approve) => {
				void gate.edit(cluster, undefined, () => releaseTurn.promise);
				const waiting = guard.dispatch(start, approve);
				enqueued.resolve();
				return waiting;
			},
			guest,
			guard.signal,
			() =>
				checkGuestReadinessAuthority(withAbortSignal(guard.signal, BACKGROUND_CONTEXT), async () => {
					if (!editable) throw refusal;
					return cluster;
				}),
		),
	);
	const rejected = assert.rejects(review, (error) => error === refusal);
	try {
		await enqueued.promise;
		editable = false;
	} finally {
		releaseTurn.resolve();
		await rejected;
	}
	assert.deepEqual(requests, []);
});

it("releases the queue after readiness approval times out or is cancelled, ignoring late approval", async (test) => {
	const requests: string[] = [];
	setProxmoxTransportForTests(async (req) => {
		requests.push(req.url);
		return { status: 200, bodyText: "{}" };
	});
	test.after(() => setProxmoxTransportForTests(null));
	let deadline = new AbortController();
	test.mock.method(AbortSignal, "timeout", (ms: number) => {
		assert.equal(ms, 5_000);
		return deadline.signal;
	});
	for (const reason of ["deadline", "caller"] as const) {
		deadline = new AbortController();
		const gate = newGate();
		const caller = new AbortController();
		const approval = Promise.withResolvers<string>();
		const checking = Promise.withResolvers<void>();
		const ended = new Error("panel closed");
		const review = gate.run(cluster, caller.signal, stored, stored, (_record, guard) =>
			readGuestReadinessRegistration(auth, guard.dispatch, guest, guard.signal, () =>
				checkGuestReadinessAuthority(withAbortSignal(guard.signal, BACKGROUND_CONTEXT), async () => {
					checking.resolve();
					return approval.promise;
				}),
			),
		);
		const refused = assert.rejects(review, (error) =>
			reason === "caller" ? error === ended : /guestReadinessUnavailable/.test(String(error)),
		);
		try {
			await checking.promise;
			const edit = gate.edit(cluster, undefined, async () => "next edit");
			if (reason === "deadline") deadline.abort(new DOMException("fixture deadline", "TimeoutError"));
			else caller.abort(ended);
			assert.equal(await edit, "next edit");
			await refused;
		} finally {
			approval.resolve(cluster);
			await refused;
		}
		assert.deepEqual(requests, []);
	}
});
