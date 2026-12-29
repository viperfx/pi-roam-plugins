import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { it } from "node:test";
import { setTimeout as delay, setImmediate as flush } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type FolderPath,
	type PiRoamPrincipal,
	until,
	type WithTicks,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { owner, person, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { PHOTO_MAP_SPEC } from "../../../shared/system-map/examples.ts";
import { cards } from "../../../shared/system-map/interaction.ts";
import { MapKind } from "../contract.ts";
import {
	applyFeedAttempt,
	boundCredential,
	checkDonorChange,
	FeedRuns,
	type Job,
	runTickJobs,
	tokenSource,
} from "../feed.server.ts";
import { compute } from "../feed.worker.ts";
import { applyFeedUpdates } from "../sample.ts";
import {
	endpoint,
	isPublicFeedAddress,
	pinFolder,
	publicFeedLookup,
	readEndpoint,
	readWorkspaceFile,
} from "../sources.server.ts";

it("bounds worker execution and accepts only card and chart updates", async () => {
	const input = JSON.stringify({ now: 4, file: "3", api: { quantity: 2 }, charts: { jobs: { level: 1 } } });
	assert.deepEqual(
		await compute(
			`if(typeof process!=='undefined'||typeof fetch!=='undefined'||typeof require!=='undefined'||typeof setTimeout!=='undefined') throw Error();return [{node:'jobs',append:[now,Number(file),api.quantity,charts.jobs.level]}]`,
			input,
		),
		[{ node: "jobs", append: [4, 3, 2, 1] }],
	);
	assert.deepEqual(await compute('return [{node:"jobs",subtitle:null,status:"normal"}]', input), [
		{ node: "jobs", subtitle: null, status: "normal" },
	]);
	for (const body of [
		"while(true){}",
		'return [{node:"jobs",title:"edited",status:"warning"}]',
		'return [{node:"jobs",status:"critical"}]',
		'return [{node:"jobs",subtitle:"x".repeat(161)}]',
		'return [{node:"jobs",span:2}]',
		'return [{node:"jobs",values:[Infinity]}]',
		"return []",
		"return new ArrayBuffer(30000000)",
	])
		await assert.rejects(compute(body, input));
});
function scheduled(name: string, due: number, map = name): Job {
	return {
		map: map as Job["map"],
		workspace: "workspace" as Job["workspace"],
		by: { kind: "person", person: "owner" } as Job["by"],
		credential: "",
		folder: "",
		pin: "",
		failures: 0,
		due,
		config: {
			version: `version-${name}`,
			name,
			seconds: 10,
			code: "return []",
			url: "",
			path: "",
			enabled: true,
			hasToken: false,
			last: 0,
			status: "idle",
		},
	};
}
const tickOptions = { aborted: () => false, current: () => true, retire: async () => {} };

it("serializes same-map scripts through commit but starts a different map in parallel", { timeout: 5000 }, async () => {
	const first = scheduled("first", 1, "shared");
	const second = scheduled("second", 2, "shared");
	const other = scheduled("other", 3);
	const jobs = [first, second, other];
	const shared = { revision: 1, spec: PHOTO_MAP_SPEC };
	const started: string[] = [];
	const mayCommit = Promise.withResolvers<void>();
	const tick = runTickJobs([other, second, first], new FeedRuns(), {
		...tickOptions,
		execute: async (job) => {
			started.push(job.config.name);
			if (job === other) return;
			const revision = shared.revision;
			const updates = [{ node: job === first ? "api" : "cache", subtitle: job.config.name }];
			const result = { updates, spec: applyFeedUpdates(shared.spec, updates) };
			if (job === first) await mayCommit.promise;
			applyFeedAttempt(jobs, job, shared, { credential: "", revision, result }, 100);
		},
	});
	assert.deepEqual(started, ["first", "other"]);
	mayCommit.resolve();
	await tick;
	assert.deepEqual(started, ["first", "other", "second"]);
	assert.equal(shared.revision, 3);
	assert.equal(cards(shared.spec).find((card) => card.id === "api")?.subtitle, "first");
	assert.equal(cards(shared.spec).find((card) => card.id === "cache")?.subtitle, "second");
	assert.deepEqual(
		jobs.slice(0, 2).map((job) => job.config.status),
		["ok", "ok"],
	);
});

it(
	"shares four slots with manual tests and counts at most sixteen actual scheduled starts",
	{ timeout: 5000 },
	async () => {
		const jobs = Array.from({ length: 28 }, (_, i) => scheduled(`job${i}`, i, i < 16 ? `map${i % 4}` : `map${i}`));
		const runs = new FeedRuns();
		const held = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
		let active = held.length;
		let peak = active;
		const manual = held.map((gate, i) =>
			runs.start(
				jobs[i]!,
				async () => {
					await gate.promise;
					active--;
				},
				tickOptions.retire,
			),
		);
		assert.ok(manual.every(Boolean));
		await runTickJobs(jobs, runs, {
			...tickOptions,
			execute: async () => assert.fail("all four slots are held"),
		});
		assert.equal(
			runs.start(jobs[20]!, async () => {}, tickOptions.retire),
			undefined,
		);

		// Free one slot. These oldest jobs are still blocked by three manual tests; the future cap must not omit later maps.
		held[3]!.resolve();
		await manual[3];
		const pending = jobs.filter((job) => job.map !== jobs[3]!.map);
		const started: Job[] = [];
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const tick = runTickJobs(pending, runs, {
			...tickOptions,
			current: (job) => job !== jobs[17],
			execute: async (job) => {
				started.push(job);
				peak = Math.max(peak, ++active);
				if (job === jobs[16]) await first.promise;
				if (job === jobs[0]) await second.promise;
				active--;
			},
		});
		assert.deepEqual(started, [jobs[16]]);
		held[0]!.resolve();
		await manual[0];
		await flush();
		assert.deepEqual(
			started,
			[jobs[16], jobs[0]],
			"a newly free manual slot admits waiting work before a scheduled job settles",
		);
		first.resolve();
		second.resolve();
		held[1]!.resolve();
		held[2]!.resolve();
		await tick;
		await Promise.all(manual);
		assert.equal(peak, 4);
		assert.equal(started.length, 16);
		assert.ok(!started.includes(jobs[17]!));
		assert.equal(new Set(started).size, 16);
	},
);

it(
	"settles sibling workers before reporting a commit error and stops admissions on abort",
	{ timeout: 5000 },
	async () => {
		const jobs = Array.from({ length: 6 }, (_, i) => scheduled(`job${i}`, i));
		const runs = new FeedRuns();
		const fail = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const abort = new AbortController();
		const started: Job[] = [];
		const settled: Job[] = [];
		let reported = false;
		const tick = runTickJobs(jobs, runs, {
			...tickOptions,
			aborted: () => abort.signal.aborted,
			execute: async (job, active) => {
				started.push(job);
				if (job === jobs[0]) {
					await fail.promise;
					throw new Error("fixture details that must not reach logs");
				}
				await finish.promise;
				if (job === jobs[1]) assert.equal(active.controller.signal.aborted, true);
				settled.push(job);
			},
		}).catch((error: unknown) => {
			reported = true;
			throw error;
		});
		const check = assert.rejects(tick, /^Error: A chart script attempt could not be recorded/);
		assert.deepEqual(started, jobs.slice(0, 4));
		fail.resolve();
		await flush();
		assert.equal(reported, false);
		assert.deepEqual(started, jobs.slice(0, 5), "a failed commit does not stop other eligible jobs");
		abort.abort();
		runs.abort(jobs[1]!.map, "stale-version");
		runs.abort(jobs[1]!.map, jobs[1]!.config.version);
		finish.resolve();
		await check;
		assert.deepEqual(settled, jobs.slice(1, 5));
		assert.deepEqual(started, jobs.slice(0, 5));
		assert.ok(runs.canStart(jobs[1]!));
	},
);

it("leaves previous due and failure status intact for stale successes and failures", () => {
	const job = scheduled("card", 40);
	const snapshot = { revision: 2, spec: PHOTO_MAP_SPEC };
	const updates = [{ node: "cache", subtitle: "updated" }];
	const success = { updates, spec: applyFeedUpdates(snapshot.spec, updates) };
	for (const result of [success, undefined]) {
		for (const [due, current, revision] of [
			[job, job, 1],
			[{ ...job, due: 39 }, job, 2],
			[scheduled("card", 40, "other"), job, 2],
			[{ ...job, workspace: "other" as Job["workspace"] }, job, 2],
			[{ ...job, config: { ...job.config, version: "old" } }, job, 2],
			[job, { ...job, config: { ...job.config, enabled: false } }, 2],
		] as const) {
			const draft = structuredClone(current);
			applyFeedAttempt([draft], due, snapshot, { revision, credential: "", result }, 100);
			assert.deepEqual(draft, current);
			assert.deepEqual(snapshot, { revision: 2, spec: PHOTO_MAP_SPEC });
		}
	}
	const current = structuredClone(job);
	for (let failures = 1; failures <= 3; failures++) {
		applyFeedAttempt(
			[current],
			structuredClone(current),
			snapshot,
			{ revision: 2, credential: "", result: undefined },
			100 * failures,
		);
		assert.equal(current.failures, failures);
		assert.equal(current.due, 100 * failures + 10_000);
		assert.equal(current.config.last, 100 * failures);
	}
	assert.equal(current.config.status, "paused");
	assert.equal(current.config.enabled, false);
	assert.notEqual(current.config.version, job.config.version);
});

it("protects exact donor scope and pinned URL, and allows matching repairs and rotation", () => {
	const donor = scheduled("donor", 0, "map");
	donor.config.url = "https://metrics.example.test/v1";
	donor.credential = "ref-old";
	const dependent = scheduled("dependent", 0, "map");
	dependent.config.tokenFrom = donor.config.name;
	dependent.config.url = donor.config.url;
	const wrongUrl = structuredClone(dependent);
	wrongUrl.config.name = "wrongUrl";
	wrongUrl.config.url = "https://metrics.example.test/v2";
	const otherMap = { ...dependent, map: "other" as Job["map"] };
	const otherPlace = { ...dependent, workspace: "other" as Job["workspace"] };
	const noToken = { ...donor, credential: "" };
	const indirect = { ...donor, config: { ...donor.config, tokenFrom: "third" } };
	const rotated = { ...donor, credential: "ref-new" };
	assert.equal(tokenSource([donor], dependent), donor);
	assert.equal(boundCredential([rotated], dependent), "ref-new");
	for (const wrong of [wrongUrl, otherMap, otherPlace]) assert.throws(() => tokenSource([donor], wrong));
	for (const wrong of [noToken, indirect]) assert.throws(() => tokenSource([wrong], dependent));
	assert.doesNotThrow(() => checkDonorChange([wrongUrl, otherMap, otherPlace], donor, undefined));
	assert.doesNotThrow(() => checkDonorChange([dependent, wrongUrl, otherMap, otherPlace], donor, rotated));
	assert.doesNotThrow(() => checkDonorChange([dependent, otherMap, otherPlace], undefined, rotated));
	assert.throws(() => checkDonorChange([dependent, wrongUrl], undefined, rotated), /wrongUrl/);
	for (const wrong of [
		undefined,
		noToken,
		indirect,
		{ ...donor, config: { ...donor.config, url: wrongUrl.config.url } },
	])
		assert.throws(() => checkDonorChange([dependent, otherPlace], donor, wrong), /dependent/);
	assert.throws(() => checkDonorChange([dependent], undefined, noToken), /dependent/);

	const snapshot = { revision: 1, spec: PHOTO_MAP_SPEC };
	const updates = [{ node: "cache", subtitle: "old binding" }];
	for (const result of [undefined, { updates, spec: applyFeedUpdates(snapshot.spec, updates) }]) {
		const current = structuredClone(dependent);
		applyFeedAttempt([current, rotated], dependent, snapshot, { revision: 1, credential: "ref-old", result }, 500);
		assert.deepEqual(current, dependent);
		assert.equal(snapshot.revision, 1);
	}
});

it("defers retiring an in-use binding until that map's lease is released", async () => {
	const job = scheduled("dependent", 0);
	const runs = new FeedRuns();
	const release = Promise.withResolvers<void>();
	const retired: string[] = [];
	const running = runs.start(
		job,
		async (run) => {
			run.credential = "ref-old";
			await release.promise;
			assert.equal(run.controller.signal.aborted, false, "another version must not cancel this attempt");
		},
		async (credential) => {
			retired.push(credential);
		},
	);
	runs.abort(job.map, "donor-version");
	assert.equal(runs.deferRetirement(job.map, "ref-new"), false);
	assert.equal(runs.deferRetirement(job.map, "ref-old"), true);
	assert.deepEqual(retired, []);
	release.resolve();
	await running;
	assert.deepEqual(retired, ["ref-old"]);
});

it("updates existing cards atomically, including cards without charts and cards in sections", () => {
	const spec = structuredClone(PHOTO_MAP_SPEC);
	const zone = spec.zones[1]!;
	const [api, ...otherNodes] = zone.nodes!;
	zone.nodes = otherNodes;
	zone.sections = [{ nodes: [api!] }];
	const original = structuredClone(spec);
	const next = applyFeedUpdates(spec, [
		{ node: "worker", append: [4], keep: 2, subtitle: "4 waiting", status: "active" },
		{ node: "api", subtitle: null, status: "offline" },
	]);
	const expected = structuredClone(spec);
	const target = cards(expected).find((card) => card.id === "worker")!;
	target.chart!.values = [12, 4];
	target.subtitle = "4 waiting";
	target.status = "active";
	const endpoint = cards(expected).find((card) => card.id === "api")!;
	delete endpoint.subtitle;
	endpoint.status = "offline";
	assert.deepEqual(next, expected);
	const invalidUpdates: Parameters<typeof applyFeedUpdates>[1] = [
		{ node: "unknown", status: "active" },
		{ node: "worker", status: "normal" },
		{ node: "api", append: [5], status: "active" },
		{ node: "api", keep: 2, status: "active" },
		{ node: "api" },
	];
	for (const invalid of invalidUpdates) {
		assert.throws(() => applyFeedUpdates(spec, [{ node: "worker", subtitle: "Must not save" }, { ...invalid }]));
		assert.deepEqual(spec, original);
	}
});
it("only requests an approved HTTPS URL with bounded JSON and never follows a redirect", async () => {
	for (const url of [
		"http://example.test/",
		"https://user:pass@example.test",
		"file:///tmp/file",
		"https://example.test/#secret",
		// Private, loopback, link-local/metadata, mapped and exotic literal forms.
		"https://169.254.169.254/latest/meta-data/",
		"https://10.0.0.1/",
		"https://192.168.1.1/",
		"https://127.0.0.1/",
		"https://2130706433/",
		"https://[::1]/",
		"https://[::ffff:127.0.0.1]/",
		"https://[fd00::1]/",
		// Single-label and private-suffix names.
		"https://nas/",
		"https://localhost/",
		"https://nas.local/",
		"https://host.internal/",
		"https://host.home.arpa/",
		"https://host.ts.net/",
	])
		assert.throws(() => endpoint(url), Error, url);
	assert.equal(endpoint("https://metrics.example.test/depth"), "https://metrics.example.test/depth");
	assert.equal(isPublicFeedAddress("93.184.216.34"), true);
	assert.equal(isPublicFeedAddress("100.64.0.1"), false);
	assert.equal(isPublicFeedAddress("2606:4700:4700::1111"), true);
	assert.equal(isPublicFeedAddress("fe80::1"), false);

	// DNS answers are validated as a set: one private record poisons the name, and the
	// checked lookup is what https.request dials, so there is no rebinding window.
	const lookupWith = (records: { address: string; family: number }[]) =>
		new Promise((resolve) =>
			publicFeedLookup((_host, _options, callback) => callback(null, records))(
				"metrics.example.test",
				{},
				(error, address) => resolve(error ? "refused" : address),
			),
		);
	assert.equal(await lookupWith([{ address: "93.184.216.34", family: 4 }]), "93.184.216.34");
	assert.equal(
		await lookupWith([
			{ address: "93.184.216.34", family: 4 },
			{ address: "169.254.169.254", family: 4 },
		]),
		"refused",
	);
	assert.equal(await lookupWith([]), "refused");

	const signal = AbortSignal.timeout(2000);
	const url = "https://metrics.example.test/depth";
	const respond = (status: number, body: string) => ({
		status,
		contentLength: Buffer.byteLength(body),
		chunks: (async function* () {
			yield Buffer.from(body);
		})(),
		cancel() {},
	});
	const result = await readEndpoint(url, "example", signal, async (input, headers) => {
		assert.equal(input.href, url);
		assert.equal(headers.Authorization, "Bearer example");
		return respond(200, JSON.stringify({ depth: 42 }));
	});
	assert.deepEqual(result, { depth: 42 });
	for (const body of ['{"token":"example"}', JSON.stringify("x".repeat(65536)), "plain"])
		await assert.rejects(readEndpoint(url, "example", signal, async () => respond(200, body)));
	let cancelled = false;
	await assert.rejects(
		readEndpoint(url, "", signal, async () => ({
			status: 200,
			contentLength: null,
			chunks: (async function* () {
				yield new Uint8Array(32 * 1024);
				yield new Uint8Array(33 * 1024);
			})(),
			cancel() {
				cancelled = true;
			},
		})),
		/Response too large/,
	);
	assert.equal(cancelled, true);

	// Redirects are refused, not followed to a second (unchecked) destination.
	await assert.rejects(readEndpoint(url, "example", signal, async () => respond(302, "{}")));
});
it(
	"reads only regular workspace files without following links or changed roots",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "map-files-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const folder = join(root, "workspace");
		await mkdir(join(folder, "metrics"), { recursive: true });
		const pin = await pinFolder(folder);
		await writeFile(join(folder, "metrics/value"), "2");
		await writeFile(join(root, "other"), "3");
		await symlink(root, join(folder, "redirect"));
		await symlink(join(root, "other"), join(folder, "file"));
		await link(join(root, "other"), join(folder, "hard"));
		assert.equal(await readWorkspaceFile(folder, pin, "metrics/value"), "2");
		for (const path of [
			"../other",
			"/etc/passwd",
			"redirect/other",
			"file",
			"hard",
			"metrics/../file",
			".env",
			"metrics",
			"a\\b",
		])
			await assert.rejects(readWorkspaceFile(folder, pin, path));
		await assert.rejects(readWorkspaceFile(root, pin, "other"));
	},
);
it("saves disabled feeds, tests without writing, runs on the clock and rejects stale changes", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "map-job-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const plugin = await stagePlugin(root, "systemmap");
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, context);
	try {
		const machine = await server.host.root(
			async (ctx) => (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value as MachineId,
			context,
		);
		const folder = await mkdtemp(join(tmpdir(), "map-workspace-"));
		t.after(() => rm(folder, { recursive: true, force: true }));
		await writeFile(join(folder, "depth.json"), '{"depth":33}');
		const harness = await testHarness(
			server,
			{ plugins: [plugin], location: { machine, folder: folder as FolderPath } },
			context,
		);
		try {
			const principal = await owner(server, context);
			const workspace = harness.workspace;
			const { thing } = await server.host.root(
				async (ctx) =>
					makeThing(
						await ctx.get(Things, {}),
						MapKind,
						{ workspace, name: "Queues", by: { kind: "person", person: principal.person }, input: {} },
						ctx,
					),
				context,
			);
			function asAgent<T>(
				fn: (agent: WithTicks<typeof MapKind.contract, ["edit"]>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
			) {
				return server.host.root(
					async (ctx) => fn(withTicks(await ctx.get(MapKind.contract, { thing, workspace }), "edit")!, ctx),
					context,
					{ principal: { kind: "worker", session: harness.session } },
				);
			}
			const participant = await person(
				server,
				{ name: "Participant", in: [workspace], role: "participant" },
				context,
			);
			await server.host.root(
				async (ctx) => {
					const editor = withTicks(await ctx.get(MapKind.contract, { thing, workspace }), "edit")!;
					assert.equal(await editor.feeds({ action: "list" }, ctx), null);
					assert.equal(
						await editor.feeds(
							{
								action: "save",
								name: "refused",
								version: "",
								url: "https://example.test",
								code: "return []",
								path: "",
								seconds: 10,
							},
							ctx,
						),
						null,
					);
				},
				context,
				{ principal: participant },
			);
			await server.host.root(
				async (ctx) => {
					const editor = withTicks(await ctx.get(MapKind.contract, { thing, workspace }), "edit")!;
					const name = "depth";
					const script = {
						name,
						seconds: 10,
						code: `const depth = ${process.platform === "linux" ? "JSON.parse(file).depth" : "33"};
							return [{node:'worker',append:[depth],subtitle:depth+' previews waiting',status:'warning'},
							        {node:'api',status:'active'}]`,
					};
					await editor.propose({ revision: 1, script }, ctx);
					const list = async () => (await editor.feeds({ action: "list" }, ctx))!.items;
					await assert.rejects(editor.propose({ revision: 1, script }, ctx));
					await assert.rejects(editor.propose({ revision: 2, script: { ...script, name: "old" } }, ctx));
					const draft = (await list())[0]!;
					assert.equal(draft.enabled, false);
					const endpoint = {
						...script,
						action: "save" as const,
						path: "",
						url: "https://metrics.example.test/v1",
					};
					const sealed = await editor.feeds(
						{ ...endpoint, version: draft.version, token: "private-test-bearer" },
						ctx,
					);
					assert.equal(sealed?.items[0]?.hasToken, true);
					assert.ok(!JSON.stringify(sealed).includes("private-test-bearer"));
					await asAgent(async (agent, c) => {
						const linked = {
							...script,
							name: "linked",
							tokenFrom: name,
							...(process.platform === "linux" ? { path: "depth.json" } : {}),
						};
						await assert.rejects(
							agent.propose(
								{ revision: 1, script: { ...linked, url: "https://metrics.example.test/other" } },
								c,
							),
						);
						await assert.rejects(agent.propose({ revision: 1, script: { ...linked, path: "../outside" } }, c));
						await assert.rejects(
							agent.propose({ revision: 1, script: { ...linked, url: "http://metrics.example.test/" } }, c),
						);
						await agent.propose({ revision: 1, script: linked }, c);
						const metadata = await agent.sources({ revision: 1 }, c);
						assert.doesNotMatch(
							JSON.stringify(metadata),
							/private-test-bearer|metrics.example|depth.json|JSON.parse/,
						);
						const source = metadata.scripts.find((s) => s.name === "linked")!;
						assert.equal(source.tokenFrom, name);
						assert.ok(source.hasUrl && source.hasToken && !source.enabled);
						assert.equal(await agent.feeds({ action: "list" }, c), null);
						await assert.rejects(
							agent.sources(
								{
									revision: 1,
									set: { name, version: sealed!.items[0]!.version, url: "https://metrics.example.test/v2" },
								},
								c,
							),
						);
						await assert.rejects(
							agent.sources(
								{ revision: 1, set: { name: "linked", version: source.version, path: "a/../outside" } },
								c,
							),
						);
					});
					const linked = (await list()).find((row) => row.name === "linked")!;
					assert.ok(linked.proposed && linked.hasToken);
					assert.equal(linked.url, endpoint.url);
					if (process.platform === "linux") assert.equal(linked.path, "depth.json");
					// The donor cannot be removed or moved to another endpoint
					// while "linked" references its token: either would purge
					// the secret the dependent still uses.
					await assert.rejects(
						editor.feeds({ action: "remove", name, version: sealed!.items[0]!.version }, ctx),
						/linked/,
					);
					await assert.rejects(
						editor.feeds(
							{ ...endpoint, version: sealed!.items[0]!.version, url: "https://metrics.example.test/v2" },
							ctx,
						),
						/linked/,
					);
					// Rotating the token on the identical endpoint is allowed:
					// dependents resolve the donor's current credential per run.
					const rotated = await editor.feeds(
						{ ...endpoint, version: sealed!.items[0]!.version, token: "rotated-test-bearer" },
						ctx,
					);
					const donor = rotated!.items.find((row) => row.name === name)!;
					assert.equal(donor.hasToken, true);
					assert.ok(!JSON.stringify(rotated).includes("rotated-test-bearer"));
					await editor.feeds({ action: "remove", name: "linked", version: linked.version }, ctx);
					const moved = await editor.feeds(
						{ ...endpoint, version: donor.version, url: "https://metrics.example.test/v2" },
						ctx,
					);
					const changed = moved!.items.find((row) => row.name === name)!;
					assert.equal(changed.hasToken, false);
					const changedSource = await asAgent((agent, c) =>
						agent.sources(
							{
								revision: 1,
								set: {
									name,
									version: changed.version,
									url: "",
									path: process.platform === "linux" ? "depth.json" : "",
								},
							},
							c,
						),
					);
					const saved = (await list())[0]!;
					assert.equal(saved.proposed, true);
					if (process.platform === "linux") assert.equal(saved.folder, folder);
					const version = changedSource.scripts[0]!.version;
					assert.equal(saved.version, version);
					await assert.rejects(editor.feeds({ action: "enable", name, version: draft.version }, ctx));
					const preview = await editor.feeds({ action: "test", name, version }, ctx);
					assert.deepEqual(JSON.parse(preview!.preview!), [
						{ node: "worker", append: [33], subtitle: "33 previews waiting", status: "warning" },
						{ node: "api", status: "active" },
					]);
					assert.deepEqual(await editor.readMap({}, ctx), { revision: 1, spec: PHOTO_MAP_SPEC });
					const url = "https://clock-fixture.example.test/v1";
					const entered = Promise.withResolvers<void>();
					const respond = Promise.withResolvers<void>();
					let requests = 0;
					// Replace only the HTTPS socket boundary. The clock still exercises
					// production source validation, request wiring and response parsing.
					const fakeRequest = (
						input: URL,
						options: https.RequestOptions,
						callback: (response: Readable) => void,
					) => {
						assert.equal(input.href, url, "only the synthetic clock endpoint may be read");
						assert.equal(options.method, "GET");
						assert.equal(options.agent, false);
						assert.equal(options.rejectUnauthorized, true);
						assert.equal(typeof options.lookup, "function");
						return Object.assign(new EventEmitter(), {
							end() {
								requests++;
								entered.resolve();
								void respond.promise.then(() =>
									callback(
										Object.assign(Readable.from([Buffer.from('{"depth":33}')]), {
											statusCode: 200,
											headers: {},
										}),
									),
								);
							},
						});
					};
					t.mock.method(https, "request", fakeRequest as unknown as typeof https.request);
					const ready = await editor.feeds({ ...script, action: "save", version, url, path: saved.path }, ctx);
					const second = await editor.feeds(
						{
							action: "save",
							name: "cache",
							version: "",
							url: "",
							path: "",
							seconds: 10,
							code: "return [{node:'cache',subtitle:'Fresh preview'}]",
						},
						ctx,
					);
					const enabled = await editor.feeds({ action: "enable", name, version: ready!.items[0]!.version }, ctx);
					const activeDepth = enabled!.items.find((row) => row.name === name)!;
					assert.ok(activeDepth.enabled);
					const cache = second!.items.find((row) => row.name === "cache")!;
					const scheduledCache = await editor.feeds(
						{ action: "enable", name: cache.name, version: cache.version },
						ctx,
					);
					const activeCache = scheduledCache!.items.find((row) => row.name === "cache")!;
					await assert.rejects(
						asAgent((agent, c) =>
							agent.sources(
								{
									revision: 1,
									set: { name, version: activeDepth.version, url: "https://metrics.example.test" },
								},
								c,
							),
						),
					);
					try {
						await Promise.race([
							entered.promise,
							delay(18000, undefined, { ref: false }).then(() => {
								throw new Error("The clock did not start the first scheduled script");
							}),
						]);
						assert.equal((await editor.readMap({}, ctx)).revision, 1);
						await assert.rejects(
							editor.feeds({ action: "test", name: cache.name, version: activeCache.version }, ctx),
							/Other scripts are running/,
						);
						// Simulate a map edit while the snapshot is in use. The next tick must retry
						// the rejected result, rather than scheduling it one full interval later.
						const spec = applyFeedUpdates(PHOTO_MAP_SPEC, [{ node: "view", subtitle: "Owner edit" }]);
						assert.equal(await editor.write({ revision: 1, spec }, ctx), 2);
					} finally {
						respond.resolve();
					}
					const snapshot = await until(
						editor.snapshot,
						(x) => x.revision >= 4,
						withAbortSignal(AbortSignal.timeout(8000), ctx),
					);
					assert.equal(snapshot.revision, 4);
					assert.equal(requests, 2);
					const updated = cards(snapshot.spec);
					assert.equal(updated.find((card) => card.id === "view")?.subtitle, "Owner edit");
					const worker = updated.find((card) => card.id === "worker")!;
					assert.equal(worker.chart?.values?.at(-1), 33);
					assert.equal(worker.subtitle, "33 previews waiting");
					assert.equal(worker.status, "warning");
					assert.equal(updated.find((card) => card.id === "api")?.status, "active");
					assert.equal(updated.find((card) => card.id === "cache")?.subtitle, "Fresh preview");
					for (const state of await list()) {
						assert.equal(state.status, "ok");
						const stopped = await editor.feeds(
							{ action: "disable", name: state.name, version: state.version },
							ctx,
						);
						const disabled = stopped!.items.find((item) => item.name === state.name)!;
						assert.equal(disabled.enabled, false);
						await editor.feeds({ action: "remove", name: disabled.name, version: disabled.version }, ctx);
					}
					assert.deepEqual(await list(), []);
				},
				context,
				{ principal },
			);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});
