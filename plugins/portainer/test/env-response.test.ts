import assert from "node:assert/strict";
import { it } from "node:test";
import type { JsonValue } from "@earendil-works/pi-roam/v1";
import { executePortainerRequestCall, type PortainerLowLevelRequest } from "../client.ts";
import { DIAGNOSTIC_COMPOSE_HEADER, publicEnvironmentView, STACK_FILE_OMITTED } from "../env-response.server.ts";

const auth = {
	baseUrl: "https://portainer.example.test/api",
	apiKey: "ptr_fixture_env_test",
	allowInsecureTls: false,
	readOnly: false,
	allowDestructive: true,
};

it("exposes names only for structured environments without mutating the source", () => {
	const data: JsonValue = {
		Name: "fixture-label",
		Env: ["TZ=fixture-one", { Name: "DEPLOY_NOTE", Value: "fixture-two", Extra: "fixture-three" }, "fixture-four"],
		services: [{ Environment: { REGION: "fixture-five", FEATURE: false } }, { eNV: "fixture-six" }],
		StackFileContent: "fixture-seven",
		Labels: { env: "ordinary label", environment: "another label" },
		key: "non-environment metadata",
	};
	const original = structuredClone(data);
	assert.deepEqual(publicEnvironmentView(data), {
		Name: "fixture-label",
		Env: { names: ["TZ", "DEPLOY_NOTE"], environmentValuesWithheld: true },
		services: [
			{ Environment: { names: ["REGION", "FEATURE"], environmentValuesWithheld: true } },
			{ eNV: { names: [], environmentValuesWithheld: true } },
		],
		StackFileContent: { content: null, reason: STACK_FILE_OMITTED },
		Labels: { env: "ordinary label", environment: "another label" },
		key: "non-environment metadata",
	});
	assert.deepEqual(data, original);
});

it("withholds opaque configuration successes and stack files while keeping ordinary batch data", async () => {
	const requests = [
		{ path: "api/stacks" },
		{ path: "/stacks/7/file" },
		{ path: "/endpoints/1/docker/_ping" },
		{ path: "/endpoints/1/docker/containers/json" },
		{ path: "/api/endpoints/1/docker/v1.44/images/fixture-org%2Ffixture-image:stable/json" },
	];
	const read = await executePortainerRequestCall(
		auth,
		{ requests, throttle_ms: 0 },
		{
			transport: async (req) => {
				const path = new URL(req.url).pathname;
				if (path.endsWith("/containers/json")) return { status: 200, bodyText: '[{"Names":["/fixture"]}]' };
				return { status: 200, bodyText: path.endsWith("/_ping") ? "OK" : "fixture-opaque-config" };
			},
		},
	);
	assert.equal(read.mode, "batch");
	const bodies = read.results.map((r) => (r.ok ? r.response?.body : undefined));
	assert.deepEqual(bodies, [
		{ content: null, reason: "Unrecognised configuration response; body withheld." },
		{ content: null, reason: "Authored Compose content is not returned because it can contain environment values." },
		"OK",
		[{ Names: ["/fixture"] }],
		{ content: null, reason: "Unrecognised configuration response; body withheld." },
	]);
});

it("does not alter submitted environment values and refuses to submit diagnostic views", async () => {
	const sent: PortainerLowLevelRequest[] = [];
	const transport = async (req: PortainerLowLevelRequest) => {
		sent.push(req);
		return { status: 200, bodyText: req.body! };
	};
	const write = {
		method: "PUT" as const,
		path: "/stacks/7",
		body: { Env: [{ name: "GROUP", value: "fixture-supplied" }] },
	};
	const r = await executePortainerRequestCall(auth, write, { transport });
	assert.equal(r.mode, "single");
	assert.deepEqual(r.response.body, { Env: { names: ["GROUP"], environmentValuesWithheld: true } });
	assert.deepEqual(JSON.parse(sent[0]!.body!), write.body);
	await assert.rejects(
		() =>
			executePortainerRequestCall(
				auth,
				{
					requests: [write, { ...write, body: r.response.body }],
				},
				{ transport },
			),
		/diagnostic export is not deployable/,
	);
	await assert.rejects(
		() =>
			executePortainerRequestCall(
				auth,
				{
					...write,
					body: { StackFileContent: `${DIAGNOSTIC_COMPOSE_HEADER}\nservices: {}` },
				},
				{ transport },
			),
		/diagnostic export is not deployable/,
	);
	await assert.rejects(
		() =>
			executePortainerRequestCall(
				auth,
				{ ...write, body: { content: null, reason: STACK_FILE_OMITTED } },
				{ transport },
			),
		/diagnostic export is not deployable/,
	);
	assert.equal(sent.length, 1);
});
