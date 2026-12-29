import assert from "node:assert/strict";
import { test } from "node:test";
import type { DraftDnsLookup } from "../../../shared/outbound-http/draft.server.ts";
import { executeProxmoxRequestCall, type ProxmoxLowLevelRequest, probeProxmoxConnection } from "../client.ts";

const config = {
	baseUrl: "https://pve.example.net:8006",
	tokenId: "fixture-token",
	secret: "fictional-proxmox-key",
	allowInsecureTls: false,
};

const version = { status: 200, bodyText: '{"data":{"version":"9.0"}}' };
const empty = { status: 200, bodyText: '{"data":[]}' };

test("draft reads share one dual-stack pin and leave the configured URL intact", async () => {
	const records = [
		{ address: "8.8.8.8", family: 4 },
		{ address: "2001:4860:4860::8888", family: 6 },
	];
	const lookups: string[] = [];
	const resolveDraftDns: DraftDnsLookup = (hostname, options, reply) => {
		assert.equal(options.all, true);
		lookups.push(hostname);
		reply(null, records);
	};
	const reads: ProxmoxLowLevelRequest[] = [];
	const probe = await probeProxmoxConnection(config, {
		requirePublicAddress: true,
		resolveDraftDns,
		transport: async (req) => {
			reads.push(req);
			const url = new URL(req.url);
			assert.equal(url.origin, config.baseUrl);
			assert.equal(req.draftPin?.origin, config.baseUrl);
			const lookup = req.draftPin?.lookup;
			assert.ok(lookup);
			lookup(url.hostname, { all: true }, (error, actual) => {
				assert.ifError(error);
				assert.deepEqual(actual, records);
			});
			return url.pathname.endsWith("/version") ? version : empty;
		},
	});
	assert.equal(probe.result.ok, true);
	assert.deepEqual(lookups, ["pve.example.net."]);
	assert.equal(reads.length, 3);
	assert.ok(reads.every((read) => read.draftPin === reads[0]?.draftPin && read.signal === reads[0]?.signal));
	assert.equal(reads[0]?.signal?.aborted, true);
});

test("caller cancellation during an optional read cannot become a successful probe", async () => {
	const controller = new AbortController();
	const reason = new Error("Probe cancelled");
	const probe = probeProxmoxConnection(config, {
		signal: controller.signal,
		transport: async ({ url }) => {
			if (url.endsWith("/version")) return version;
			controller.abort(reason);
			return empty;
		},
	});
	await assert.rejects(probe, reason);
});

test("checks actual form bytes for the whole batch before preparing to dispatch", async () => {
	let checks = 0;
	let sends = 0;
	await assert.rejects(
		executeProxmoxRequestCall(
			{
				...config,
				readOnly: false,
				allowDestructive: true,
				dispatch: async (start) => {
					checks += 1;
					return start();
				},
			},
			{
				requests: [
					{ path: "/version" },
					{ method: "PUT", path: "/nodes/lab/qemu/101/config", body: { description: "å".repeat(180_000) } },
				],
				fail_fast: false,
			},
			{
				transport: async () => {
					sends += 1;
					return version;
				},
			},
		),
		/encoded body/,
	);
	assert.equal(checks, 0);
	assert.equal(sends, 0);
});

test("does not retry unknown transport failures or expose their message", async () => {
	let sends = 0;
	const reply = await executeProxmoxRequestCall(
		config,
		{
			requests: [{ path: "/version" }],
			retries: 2,
			retry_delay_ms: 0,
			throttle_ms: 0,
		},
		{
			transport: async () => {
				sends += 1;
				throw new Error("Synthetic internal transport detail");
			},
		},
	);
	assert.equal(reply.mode, "batch");
	assert.equal(sends, 1);
	assert.equal(reply.results[0]?.attemptCount, 1);
	assert.deepEqual(reply.results[0]?.error, {
		message: "Proxmox HTTP request failed before a response was received.",
		retriable: false,
	});
});
