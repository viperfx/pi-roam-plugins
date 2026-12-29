import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastValidatedMainPush, PUSH_VALIDATION_MARKER, readActions } from "./scripts/lib/main-push-baseline.ts";
import {
	changedFilesForEvent,
	diffRange,
	planPluginChecks,
	selectPluginsForChangedFiles,
} from "./scripts/route-plugin-checks.ts";

describe("route-plugin-checks", () => {
	const slugs = ["alpha", "beta", "gamma"];

	test("routes single-plugin changes alongside catalog.json to that plugin only", () => {
		expect(selectPluginsForChangedFiles(["plugins/beta/server.ts", "catalog.json"], slugs)).toEqual(["beta"]);
	});

	test("routes shared source and script changes to all plugins", () => {
		expect(selectPluginsForChangedFiles(["shared/workspace-finder/path-typeahead.tsx"], slugs)).toEqual(slugs);
		expect(selectPluginsForChangedFiles(["scripts/sync-catalog.ts", "plugins/alpha/web.tsx"], slugs)).toEqual(slugs);
	});

	test("routes docs-only and site-only diffs without plugin suites", () => {
		const site = [
			"README.md",
			"DESIGN.md",
			"PANE-CAPABILITIES.md",
			"plugins/beta/CHANGELOG.md",
			"plugins/beta/README.md",
			"plugins/beta/docs/agent-guide.md",
			"plugins/beta/docs/help.md",
			"tools/hydra/README.md",
			"docs/pages.md",
			"build.ts",
			"site-layout.test.ts",
			"scripts/site/previews.ts",
			"scripts/lib/catalog-order.ts",
			"shared/README.md",
			"shared/send-to-agent/README.md",
			"shared/metric-grid/preview/index.ts",
			"shared/target-picker/preview/client.ts",
			"shared/target-picker/preview/style.css",
			"assets/screenshots/demo.png",
		];
		expect(selectPluginsForChangedFiles(site, slugs)).toEqual([]);
		expect(selectPluginsForChangedFiles([...site, "catalog.json"], slugs)).toEqual([]);
		expect(selectPluginsForChangedFiles([...site, "catalog.json", "plugins/alpha/web.tsx"], slugs)).toEqual([
			"alpha",
		]);
		expect(selectPluginsForChangedFiles(["catalog.json"], slugs)).toEqual(slugs);
		for (const file of [
			"shared/send-to-agent/messages.ts",
			"shared/target-picker/preview.ts",
			"plugins/deleted/web.tsx",
			"bun.lock",
			"shared/metric-grid/test/fixture.md",
			"runtime-data.md",
			"scripts/generate-icons.ts",
			".github/workflows/build.yml",
		]) {
			expect(selectPluginsForChangedFiles([...site, file], slugs)).toEqual(slugs);
		}
		expect(selectPluginsForChangedFiles([], slugs)).toEqual(slugs);
	});

	test("keeps packaged skill Markdown and plugin fixtures in the plugin checks", () => {
		const plugins = [...slugs, "hydra"];
		const docs = ["README.md", "plugins/hydra/README.md", "catalog.json"];
		for (const path of [
			"plugins/hydra/docs/hydra-provision.md",
			"plugins/hydra/skills/hydra-provision/SKILL.md",
			"plugins/hydra/test/fixtures/example.md",
			"plugins/hydra/vendor/PROVENANCE.md",
		]) {
			const pr = planPluginChecks("pull_request", [...docs, path], plugins);
			expect(pr.siteOnly).toBe(false);
			expect(pr.plugins).toBe("hydra");
			expect(pr.matrix.include).toEqual([{ shard: 1, plugins: "hydra" }]);
			expect(planPluginChecks("push", [...docs, path], plugins).plugins).toBe(plugins.join(","));
		}
	});

	test("builds one test shard per selected plugin for small PRs", () => {
		expect(planPluginChecks("pull_request", ["plugins/beta/server.ts", "catalog.json"], slugs)).toEqual({
			plugins: "beta",
			siteOnly: false,
			matrix: { include: [{ shard: 1, plugins: "beta" }] },
		});
		expect(
			planPluginChecks("pull_request", ["plugins/gamma/web.tsx", "plugins/alpha/web.tsx"], slugs).matrix.include,
		).toEqual([
			{ shard: 1, plugins: "alpha" },
			{ shard: 2, plugins: "gamma" },
		]);
	});

	test("splits the full test set into at most four nonempty, disjoint shards", () => {
		const all = Array.from({ length: 23 }, (_, i) => `plugin${i.toString().padStart(2, "0")}`);
		for (const [event, files] of [
			["push", ["plugins/plugin00/web.tsx"]],
			["pull_request", ["shared/component.ts"]],
			["pull_request", []], // If the diff is unavailable, test everything.
			["workflow_dispatch", []],
			["pull_request", ["catalog.json"]],
			["pull_request", ["README.md", "catalog.json", "shared/component.ts"]],
		] as const) {
			const plan = planPluginChecks(event, files, all);
			expect(plan.siteOnly).toBe(false);
			expect(plan.plugins).toBe(all.join(","));
			const groups = plan.matrix.include.map(({ plugins }) => plugins.split(","));
			expect(groups.map((group) => group.length)).toEqual([6, 6, 6, 5]);
			expect(groups.flat()).toEqual(all);
		}
	});

	test("does not start any plugin test shard for site-only PRs or pushes", () => {
		for (const event of ["pull_request", "push"]) {
			for (const docs of [
				["README.md"],
				["plugins/beta/README.md"],
				["plugins/beta/CHANGELOG.md", "catalog.json"],
				["plugins/beta/docs/agent-guide.md"],
				["docs/design.md"],
			]) {
				expect(planPluginChecks(event, docs, slugs)).toEqual({
					plugins: "",
					siteOnly: true,
					matrix: { include: [] },
				});
			}
		}
	});

	test("uses a merge base for PRs and the full before/after range for pushes", () => {
		const a = "a".repeat(40),
			b = "b".repeat(40);
		expect(diffRange("pull_request", a, b)).toBe(`${a}...${b}`);
		expect(diffRange("push", a, b)).toBe(`${a}..${b}`);
		expect(diffRange("push", "0".repeat(40), b)).toBeUndefined();
		expect(diffRange("push", a, "")).toBeUndefined();
		expect(diffRange("workflow_dispatch", a, b)).toBeUndefined();
	});
});

const repository = "rcarmo/pi-roam-plugins";
const exampleSha = "a".repeat(40);
const completed = (name: string, conclusion = "success") => ({ name, conclusion, status: "completed" });
const attemptJobs = (siteOnly = false) => [
	{
		...completed("deploy"),
		steps: [completed(PUSH_VALIDATION_MARKER), completed("Deploy to GitHub Pages", "skipped")],
	},
	{
		...completed("build"),
		steps: [
			completed("Build the catalogue and run repository and site tests"),
			completed("Validate catalog, manifests, TypeScript, and Biome", siteOnly ? "skipped" : "success"),
			completed("Validate catalogue metadata for the site", siteOnly ? "success" : "skipped"),
		],
	},
	{
		...completed("Plugin tests (shard 1)", siteOnly ? "skipped" : "success"),
		steps: siteOnly ? [] : [completed("Run plugin test suites")],
	},
];
const pushRun = (head_sha = exampleSha) => ({
	id: 42,
	run_attempt: 2,
	path: ".github/workflows/build.yml",
	event: "push",
	head_branch: "main",
	status: "completed",
	conclusion: "success",
	repository: { full_name: repository },
	head_repository: { full_name: repository },
	head_sha,
});
const jobsPage = (jobs: ReturnType<typeof attemptJobs>, head_sha = exampleSha) => ({
	total_count: jobs.length,
	jobs: jobs.map((job) => ({ ...job, run_id: 42, run_attempt: 2, head_sha })),
});
const fixtureRead = (runs: unknown, jobs: unknown) => async (path: string) => {
	if (path.includes("/workflows/")) return { workflow_runs: runs };
	return jobs;
};

describe("validated main push baseline", () => {
	test("reads only the latest main push and the exact successful attempt, including a validated stale tip", async () => {
		const paths: string[] = [];
		for (const siteOnly of [false, true]) {
			const read = fixtureRead([pushRun()], jobsPage(attemptJobs(siteOnly)));
			expect(
				await lastValidatedMainPush(repository, async (path) => {
					paths.push(path);
					return await read(path);
				}),
			).toBe(exampleSha);
		}
		const expected = [
			`repos/${repository}/actions/workflows/build.yml/runs?branch=main&event=push&status=success&per_page=1`,
			`repos/${repository}/actions/runs/42/attempts/2/jobs?per_page=100`,
		];
		expect(paths).toEqual([...expected, ...expected]);
	});

	test("rejects unsuccessful, manual, forked, foreign, or unavailable run records", async () => {
		const run = pushRun();
		for (const runs of [
			[],
			{},
			[{ ...run, status: "in_progress" }],
			[{ ...run, conclusion: "failure" }],
			[{ ...run, conclusion: "cancelled" }],
			[{ ...run, event: "workflow_dispatch" }],
			[{ ...run, event: "pull_request" }],
			[{ ...run, head_branch: "another-branch" }],
			[{ ...run, head_repository: { full_name: "somebody/fork" } }],
			[{ ...run, repository: { full_name: "somebody/other-repo" } }],
			[{ ...run, path: ".github/workflows/other.yml" }],
			[{ ...run, head_sha: "0".repeat(40) }],
			[{ ...run, run_attempt: 0 }],
		]) {
			expect(await lastValidatedMainPush(repository, fixtureRead(runs, jobsPage(attemptJobs())))).toBeUndefined();
		}
	});

	test("rejects truncated jobs pages, deploy-only retries, old marker-less runs and incorrect matrix results", async () => {
		const jobs = attemptJobs();
		const [deploy, build, shard] = jobs;
		const complete = jobsPage(jobs);
		for (const page of [
			{ ...complete, total_count: 101 }, // Do not trust a potentially incomplete page.
			{ ...complete, jobs: complete.jobs.map((job) => ({ ...job, run_attempt: 1 })) },
			jobsPage(jobs, "b".repeat(40)), // Never read results for a different commit.
			jobsPage([deploy!]), // A deploy-only retry is missing this attempt's checks.
			jobsPage([{ ...deploy!, steps: [completed("Deploy to GitHub Pages")] }, build!, shard!]),
			jobsPage([deploy!, build!]),
			jobsPage([deploy!, build!, { ...shard!, conclusion: "skipped" }]),
			jobsPage([deploy!, build!, { ...shard!, conclusion: "failure" }]),
			jobsPage([deploy!, build!, { ...shard!, steps: [completed("Run plugin test suites", "failure")] }]),
		]) {
			expect(await lastValidatedMainPush(repository, fixtureRead([pushRun()], page))).toBeUndefined();
		}
	});

	test("falls back for either API lookup failure without forwarding or exposing the token", async () => {
		const token = "fixture-not-a-real-token";
		const options: RequestInit[] = [];
		const read = readActions("https://api.example.invalid/", token, async (_url, init) => {
			options.push(init);
			return new Response(token, { status: 403 });
		});
		expect(await lastValidatedMainPush(repository, read)).toBeUndefined();
		expect(options).toHaveLength(1);
		expect(options[0]?.redirect).toBe("error");
		expect(new Headers(options[0]?.headers).get("authorization")).toBe(`Bearer ${token}`);
		await expect(read("some-path")).rejects.toThrow(/^GitHub Actions API returned 403$/);
		expect(
			await lastValidatedMainPush(repository, async (path) => {
				if (path.includes("/workflows/")) return { workflow_runs: [pushRun()] };
				throw new Error("jobs request unavailable");
			}),
		).toBeUndefined();
		expect(
			await lastValidatedMainPush(
				repository,
				readActions("https://api.example.invalid", "", async () => {
					throw new Error("should not make an unauthenticated request");
				}),
			),
		).toBeUndefined();
	});

	test("routes queued docs behind unseen runtime commits from a checked ancestor", async () => {
		const dir = await mkdtemp(join(tmpdir(), "plugin-route-history-"));
		try {
			const git = (...args: string[]) => {
				const res = Bun.spawnSync(
					[
						"git",
						"-c",
						"user.name=CI fixture",
						"-c",
						"user.email=ci@example.invalid",
						"-c",
						"commit.gpgsign=false",
						...args,
					],
					{ cwd: dir },
				);
				if (res.exitCode !== 0) throw new Error(res.stderr.toString());
				return res.stdout.toString().trim();
			};
			const commit = (name: string) => {
				git("add", ".");
				git("commit", "-qm", name);
				return git("rev-parse", "HEAD");
			};
			git("init", "-q", "--initial-branch=main", "--object-format=sha1");
			await mkdir(join(dir, "plugins/alpha"), { recursive: true });
			await writeFile(join(dir, "plugins/alpha/server.ts"), "previous runtime");
			await writeFile(join(dir, "README.md"), "previous docs");
			const trusted = commit("verified push");
			await writeFile(join(dir, "plugins/alpha/server.ts"), "unvalidated runtime");
			const pendingCode = commit("pending push replaced by docs");
			await writeFile(join(dir, "README.md"), "new docs");
			const head = commit("docs push");
			const divergent = git("commit-tree", git("rev-parse", `${trusted}^{tree}`), "-p", trusted, "-m", "sibling");
			const context = { repository, ref: "refs/heads/main", event: "push", prBase: pendingCode, head };
			const read = (sha: string, siteOnly = false) =>
				fixtureRead([pushRun(sha)], jobsPage(attemptJobs(siteOnly), sha));
			const plugins = ["alpha", "beta"];
			const plan = async (api: ReturnType<typeof fixtureRead>, change = context) =>
				planPluginChecks(change.event, await changedFilesForEvent(dir, change, api), plugins);
			expect(git("diff", "--name-only", `${pendingCode}..${head}`, "--")).toBe("README.md");
			expect(await changedFilesForEvent(dir, context, read(trusted))).toEqual([
				"README.md",
				"plugins/alpha/server.ts",
			]);
			expect((await plan(read(trusted))).plugins).toBe("alpha,beta");
			for (const invalid of [divergent, exampleSha, head]) {
				expect((await plan(read(invalid))).plugins).toBe("alpha,beta");
			}
			expect((await plan(fixtureRead([], {}))).plugins).toBe("alpha,beta");
			expect((await plan(read(trusted), { ...context, head: pendingCode })).plugins).toBe("alpha,beta");
			expect((await plan(read(trusted, true))).siteOnly).toBe(false);
			expect((await plan(read(pendingCode))).siteOnly).toBe(true);

			let lookups = 0;
			const noLookup = async () => {
				lookups++;
				return {};
			};
			expect((await plan(noLookup, { ...context, event: "pull_request" })).siteOnly).toBe(true);
			expect((await plan(noLookup, { ...context, event: "pull_request", prBase: trusted })).plugins).toBe("alpha");
			expect((await plan(noLookup, { ...context, event: "workflow_dispatch" })).plugins).toBe("alpha,beta");
			expect((await plan(noLookup, { ...context, ref: "refs/heads/other" })).plugins).toBe("alpha,beta");
			expect(lookups).toBe(0);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("publication workflow", () => {
	type Step = {
		name?: string;
		id?: string;
		if?: string;
		run?: string;
		env?: Record<string, string>;
		uses?: string;
		with?: Record<string, string>;
	};
	type Job = { steps: Step[]; needs?: string[]; if?: string; permissions?: Record<string, string> };
	const workflow = async () =>
		Bun.YAML.parse(await Bun.file(join(import.meta.dir, ".github/workflows/build.yml")).text()) as {
			permissions: Record<string, string>;
			jobs: Record<string, Job>;
		};

	test("keeps credential and artifact boundaries and the baseline marker on the gated job", async () => {
		const { permissions, jobs } = await workflow();
		expect(permissions).toEqual({ contents: "read" });
		const { routes, deploy, build, "plugin-tests": plugins } = jobs;
		expect(routes?.permissions).toEqual({ contents: "read", actions: "read" });
		const route = routes?.steps.find(({ id }) => id === "route");
		expect(route?.env?.PR_BASE_SHA).toBe(`\${{ github.event.pull_request.base.sha }}`);
		expect(route?.env?.GITHUB_ACTIONS_READ_TOKEN).toBe(
			`\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && github.token || '' }}`,
		);
		expect(build?.steps.map(({ name }) => name)).toEqual(
			expect.arrayContaining(attemptJobs()[1]!.steps.map(({ name }) => name)),
		);
		expect(plugins?.steps.some(({ name }) => name === "Run plugin test suites")).toBe(true);
		expect(deploy?.permissions).toEqual({ contents: "write" });
		expect(deploy?.needs).toEqual(["routes", "build", "plugin-tests"]);
		expect(deploy?.if).toContain("!cancelled() && needs.build.result == 'success'");
		expect(deploy?.if).toContain("needs.plugin-tests.result == 'success'");
		expect(deploy?.if).toContain(
			"needs.plugin-tests.result == 'skipped' && needs.routes.outputs.site_only == 'true'",
		);
		expect(deploy?.if).toContain("github.ref == 'refs/heads/main'");
		expect(deploy?.steps[0]?.name).toBe(PUSH_VALIDATION_MARKER);
		expect(deploy?.steps.slice(1).map((step) => step.if)).toEqual([
			"steps.main-tip.outputs.current == 'true'",
			"steps.main-tip.outputs.current == 'true'",
		]);
		expect(deploy?.steps[1]?.with).toEqual({ name: "catalog-site", path: "docs/" });
		expect(deploy?.steps.slice(1).map((step) => step.uses?.split("@")[0])).toEqual([
			"actions/download-artifact",
			"peaceiris/actions-gh-pages",
		]);
	});

	test("the live main check skips obsolete publication and fails closed on lookup errors", async () => {
		const { jobs } = await workflow();
		const run = jobs.deploy?.steps[0]?.run;
		expect(run).toBeDefined();
		const dir = await mkdtemp(join(tmpdir(), "plugin-route-tip-"));
		try {
			await writeFile(
				join(dir, "gh"),
				'#!/bin/sh\n[ "$1" = api ] && [ "$2" = "repos/$GITHUB_REPOSITORY/git/ref/heads/main" ] || exit 99\n[ "$LOOKUP_EXIT" = 0 ] || exit "$LOOKUP_EXIT"\nprintf "%s\\n" "$MAIN_TIP"\n',
				{ mode: 0o700 },
			);
			const output = join(dir, "github-output");
			for (const [tip, lookupExit, expectedExit, shouldPublish] of [
				[exampleSha, "0", 0, true],
				["b".repeat(40), "0", 0, false],
				["not-a-commit", "0", 1, false],
				["", "14", 14, false],
			] as const) {
				await writeFile(output, "");
				const result = Bun.spawnSync(["bash", "-c", run!], {
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH}`,
						GITHUB_REPOSITORY: repository,
						GITHUB_SHA: exampleSha,
						GITHUB_OUTPUT: output,
						MAIN_TIP: tip,
						LOOKUP_EXIT: lookupExit,
					},
				});
				expect(result.exitCode).toBe(expectedExit);
				expect(await Bun.file(output).text()).toBe(shouldPublish ? "current=true\n" : "");
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

test("catalogue and Hydra CI install and verify the exact Bun pin", async () => {
	const setup = "./.github/actions/setup-pinned-bun";
	for (const [file, names] of [
		["build", ["routes", "build", "plugin-tests"]],
		["hydra", ["gate", "build"]],
	] as const) {
		const fileBody = await Bun.file(join(import.meta.dir, `.github/workflows/${file}.yml`)).text();
		const workflow = Bun.YAML.parse(fileBody) as {
			jobs: Record<string, { steps: { uses?: string }[] }>;
			on: Record<string, { paths?: string[] }>;
		};
		for (const name of names) expect(workflow.jobs[name]?.steps.some((step) => step.uses === setup)).toBe(true);
		expect(fileBody).not.toContain("bun-version-file:");
		if (file === "hydra") {
			for (const event of ["pull_request", "push"]) {
				expect(workflow.on[event]?.paths).toContain(".github/actions/setup-pinned-bun/**");
			}
		}
	}
	const action = Bun.YAML.parse(await Bun.file(join(import.meta.dir, setup, "action.yml")).text()) as {
		runs: { steps: { id?: string; run?: string; with?: Record<string, string>; env?: Record<string, string> }[] };
	};
	const [read, install, verify] = action.runs.steps;
	expect(read?.id).toBe("pin");
	expect(install?.with?.["bun-version"]).toBe(`\${{ steps.pin.outputs.version }}`);
	expect(verify?.env?.EXPECTED_BUN_VERSION).toBe(`\${{ steps.pin.outputs.version }}`);
	const dir = await mkdtemp(join(tmpdir(), "ci-bun-pin-"));
	try {
		const version = join(dir, "BUN_VERSION");
		const output = join(dir, "github-output");
		const shell = (source: string, variables: Record<string, string> = {}) =>
			Bun.spawnSync(["bash", "-c", source], {
				env: {
					...process.env,
					PATH: `${dir}:${process.env.PATH}`,
					GITHUB_WORKSPACE: dir,
					GITHUB_OUTPUT: output,
					...variables,
				},
			});
		await writeFile(version, "9.8.7\n");
		expect(shell(read!.run!).exitCode).toBe(0);
		expect(await Bun.file(output).text()).toBe("version=9.8.7\n");
		await writeFile(output, "");
		await writeFile(version, "latest\n");
		expect(shell(read!.run!).exitCode).not.toBe(0);
		expect(await Bun.file(output).text()).toBe("");
		await writeFile(
			join(dir, "bun"),
			'#!/bin/sh\n[ "$1" = --version ] || exit 99\nprintf "%s\\n" "$FIXTURE_BUN_VERSION"\n',
			{ mode: 0o700 },
		);
		const expected = { EXPECTED_BUN_VERSION: "9.8.7" };
		expect(shell(verify!.run!, { ...expected, FIXTURE_BUN_VERSION: "9.8.7" }).exitCode).toBe(0);
		expect(shell(verify!.run!, { ...expected, FIXTURE_BUN_VERSION: "9.8.8" }).exitCode).not.toBe(0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
