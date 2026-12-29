import assert from "node:assert/strict";
import { test } from "node:test";
import type { DraftDnsLookup } from "../../../shared/outbound-http/draft.server.ts";
import { executePortainerRequestCall, type PortainerLowLevelRequest, probePortainerConnection } from "../client.ts";

const config = {
	baseUrl: "https://portainer.example.net:9443",
	apiKey: "fictional-portainer-key",
	allowInsecureTls: false,
};
const version = { status: 200, bodyText: '{"Version":"2.41.0"}' };
const empty = { status: 200, bodyText: "[]" };

test("a draft probe resolves once and closes its scope after the final read", async () => {
	const records = [
		{ address: "8.8.8.8", family: 4 },
		{ address: "2001:4860:4860::8888", family: 6 },
	];
	const lookups: string[] = [];
	const resolveDraftDns: DraftDnsLookup = (hostname, _, reply) => {
		lookups.push(hostname);
		reply(null, records);
	};
	const reads: PortainerLowLevelRequest[] = [];
	const probe = await probePortainerConnection(config, {
		requirePublicAddress: true,
		resolveDraftDns,
		transport: async (req) => {
			reads.push(req);
			const url = new URL(req.url);
			assert.equal(url.origin, config.baseUrl);
			assert.equal(req.draftPin?.origin, config.baseUrl);
			const lookup = req.draftPin?.lookup;
			assert.ok(lookup);
			lookup(url.hostname, { family: 6 }, (error, address, family) => {
				assert.ifError(error);
				assert.equal(address, records[1]?.address);
				assert.equal(family, 6);
			});
			return url.pathname.endsWith("/status") ? version : empty;
		},
	});
	assert.equal(probe.result.ok, true);
	assert.deepEqual(lookups, ["portainer.example.net."]);
	assert.equal(reads.length, 3);
	assert.ok(reads.every((read) => read.draftPin === reads[0]?.draftPin && read.signal === reads[0]?.signal));
	assert.equal(reads[0]?.signal?.aborted, true);
});

test("a required probe read cannot treat a 304 as success and closes its sibling reads", async () => {
	const cancelled: string[] = [];
	const probe = await probePortainerConnection(config, {
		transport: async ({ url, signal, draftPin }) => {
			assert.equal(draftPin, undefined); // Saved test has its own admission policy.
			if (url.endsWith("/endpoints")) return { status: 304, bodyText: "" };
			return new Promise((_resolve, reject) => {
				signal?.addEventListener(
					"abort",
					() => {
						cancelled.push(new URL(url).pathname);
						reject(signal.reason);
					},
					{ once: true },
				);
			});
		},
	});
	assert.equal(probe.result.ok, false);
	assert.match(probe.result.error ?? "", /HTTP 304/);
	assert.deepEqual(cancelled, ["/api/status", "/api/stacks"]);
});

test("checks actual encoded query bytes across the batch before transport", async () => {
	let sends = 0;
	await assert.rejects(
		executePortainerRequestCall(
			config,
			{
				requests: [{ path: "/api/status" }, { path: "/api/endpoints", query: { search: "å".repeat(3_000) } }],
			},
			{
				transport: async () => {
					sends += 1;
					return version;
				},
			},
		),
		/encoded query/,
	);
	assert.equal(sends, 0);
});

test("rechecks before each raw dispatch and stops on synthetic revocation", async () => {
	const controller = new AbortController();
	const reason = new Error("Revoked");
	const calls: string[] = [];
	let checks = 0;
	const reply = executePortainerRequestCall(
		{
			...config,
			dispatch: async (start) => {
				calls.push("check");
				if (++checks === 2) controller.abort(reason);
				return start();
			},
		},
		{
			requests: [{ path: "/api/status" }, { path: "/api/endpoints" }],
			throttle_ms: 0,
			fail_fast: false,
		},
		{
			signal: controller.signal,
			transport: async ({ url }) => {
				calls.push(new URL(url).pathname);
				return version;
			},
		},
	);
	await assert.rejects(reply, reason);
	assert.deepEqual(calls, ["check", "/api/status", "check"]);
});

test("keeps Docker's already-started response for an authorised container start", async () => {
	const reply = await executePortainerRequestCall(
		{ ...config, readOnly: false, allowDestructive: true },
		{
			method: "POST",
			path: "/api/endpoints/1/docker/containers/demo/start",
		},
		{ transport: async () => ({ status: 304, bodyText: "" }) },
	);
	assert.equal(reply.mode, "single");
	assert.equal(reply.response.status, 304);
});

test("a transient reset permits a new approval, whose refusal escapes the batch", async () => {
	let approvals = 0;
	let sends = 0;
	const refused = new Error("Saved connection changed");
	const reply = executePortainerRequestCall(
		{
			...config,
			dispatch: async (start) => {
				if (++approvals === 2) throw refused;
				const request = start();
				assert.equal(sends, 1, "transport started in the approval callback");
				return request;
			},
		},
		{
			requests: [{ path: "/api/status" }, { path: "/api/endpoints" }],
			retries: 1,
			retry_delay_ms: 0,
			throttle_ms: 0,
			fail_fast: false,
		},
		{
			transport: async () => {
				sends += 1;
				throw Object.assign(new Error("Synthetic connection reset"), { code: "ECONNRESET" });
			},
		},
	);
	await assert.rejects(reply, (error) => error === refused);
	assert.equal(approvals, 2);
	assert.equal(sends, 1);
});
