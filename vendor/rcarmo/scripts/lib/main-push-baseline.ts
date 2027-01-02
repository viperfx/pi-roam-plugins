const WORKFLOW_PATH = ".github/workflows/build.yml";
export const PUSH_VALIDATION_MARKER = "Confirm validated main snapshot";
const FULL_CHECK = "Validate catalog, manifests, TypeScript, and Biome";
const SITE_CHECK = "Validate catalogue metadata for the site";
const REPO_TESTS = "Build the catalogue and run repository and site tests";
const PLUGIN_TESTS = "Run plugin test suites";
export const VALIDATION_MARKER = "Record validated checks";
const CHECK_PLUGIN = "Check selected plugin";
const TEST_PLUGIN = "Test selected plugin";
const ROUTES = "Route checks from pull request or push diff";
const REPOSITORY = "Run repository tests";
const SITE = "Build and validate the catalogue site";

export type ReadActions = (path: string) => Promise<unknown>;

export function isCommitSha(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function id(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function succeeded(entry: Record<string, unknown>): boolean {
	return entry.status === "completed" && entry.conclusion === "success";
}

function ran(job: Record<string, unknown>, stepName: string): boolean {
	return Array.isArray(job.steps) && job.steps.map(record).some((step) => step.name === stepName && succeeded(step));
}

function checkedPushAttempt(
	entries: unknown,
	runId: number,
	attempt: number,
	head: string,
	legacySuccess: boolean,
): boolean {
	const { total_count: totalCount, jobs } = record(entries);
	// Don't combine partial reruns, truncated responses or evidence from other jobs.
	if (!Array.isArray(jobs) || jobs.length !== totalCount || jobs.length > 100) return false;
	const all = jobs.map(record);
	if (all.some((job) => job.run_id !== runId || job.run_attempt !== attempt || job.head_sha !== head)) return false;
	const byName = new Map(all.map((job) => [job.name, job]));
	if (byName.size !== all.length) return false;
	const deploy = byName.get("deploy");
	const gate = byName.get("validation");
	if (gate) {
		const routes = byName.get("routes");
		const repo = byName.get("repository");
		const site = byName.get("site");
		if (
			!deploy ||
			deploy.status !== "completed" ||
			!routes ||
			!succeeded(routes) ||
			!ran(routes, ROUTES) ||
			!repo ||
			!succeeded(repo) ||
			!ran(repo, REPOSITORY) ||
			!ran(repo, "Check catalogue and shared sources") ||
			!site ||
			!succeeded(gate) ||
			!ran(gate, VALIDATION_MARKER)
		)
			return false;
		const manifests = Array.isArray(gate.steps)
			? gate.steps
					.map(record)
					.filter((step) => typeof step.name === "string" && step.name.startsWith("Validated selection: "))
			: [];
		if (manifests.length !== 1 || !succeeded(manifests[0]!)) return false;
		const manifest =
			/^Validated selection: plugins=(-|[a-z][a-z0-9]*(?:,[a-z][a-z0-9]*)*); site=(true|false); shared=(true|false)$/u.exec(
				String(manifests[0]!.name),
			);
		if (!manifest) return false;
		if (manifest[2] === "true" ? !succeeded(site) || !ran(site, SITE) : !skipped(site)) return false;
		if (manifest[3] === "true" && !ran(repo, "Run shared component tests")) return false;
		const plugins = manifest[1] === "-" ? [] : manifest[1]!.split(",");
		if (plugins.some((slug, i) => i > 0 && plugins[i - 1]! >= slug)) return false;
		const fixed = new Set(["routes", "repository", "site", "validation", "deploy"]);
		const pluginJobs = all.filter((job) => !fixed.has(String(job.name)));
		if (!plugins.length)
			return (
				pluginJobs.length === 0 ||
				(pluginJobs.length === 1 &&
					skipped(pluginJobs[0]!) &&
					["plugin-tests", "Plugin checks", "Plugin checks ()", `Plugin checks (\${{ matrix.plugin }})`].includes(
						String(pluginJobs[0]!.name),
					))
			);
		return (
			pluginJobs.length === plugins.length &&
			plugins.every((slug) => {
				const job = byName.get(`Plugin checks (${slug})`);
				return !!job && succeeded(job) && ran(job, CHECK_PLUGIN) && ran(job, TEST_PLUGIN);
			})
		);
	}

	// Accept the exact legacy attempt during migration, not an unmarked build.
	if (!legacySuccess || !deploy || !succeeded(deploy) || !ran(deploy, PUSH_VALIDATION_MARKER)) return false;
	const build = byName.get("build");
	if (!build || !succeeded(build) || !ran(build, REPO_TESTS)) return false;
	const full = ran(build, FULL_CHECK);
	const siteOnly = ran(build, SITE_CHECK);
	if (full === siteOnly) return false;
	const shards = all.filter((job) => typeof job.name === "string" && job.name.startsWith("Plugin tests (shard "));
	return siteOnly
		? shards.every(skipped)
		: shards.length > 0 && shards.every((job) => succeeded(job) && ran(job, PLUGIN_TESTS));
}

function skipped(job: Record<string, unknown>): boolean {
	return job.status === "completed" && job.conclusion === "skipped";
}

/** The newest independently validated push, even if its publication failed or was stale. */
export async function lastValidatedMainPush(repository: string, read: ReadActions): Promise<string | undefined> {
	if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) return;
	const api = `repos/${repository}/actions`;
	try {
		const runs = record(
			await read(`${api}/workflows/build.yml/runs?branch=main&event=push&status=completed&per_page=30`),
		);
		if (!Array.isArray(runs.workflow_runs)) return;
		for (const run of runs.workflow_runs.slice(0, 30).map(record)) {
			if (
				run.path !== WORKFLOW_PATH ||
				run.event !== "push" ||
				run.head_branch !== "main" ||
				run.status !== "completed" ||
				record(run.repository).full_name !== repository ||
				record(run.head_repository).full_name !== repository ||
				!isCommitSha(run.head_sha) ||
				!id(run.id) ||
				!id(run.run_attempt)
			)
				continue;
			const jobs = await read(`${api}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
			if (checkedPushAttempt(jobs, run.id, run.run_attempt, run.head_sha, run.conclusion === "success"))
				return run.head_sha;
		}
	} catch {
		// No API evidence means no independently validated baseline.
	}
}

export function readActions(
	apiUrl: string,
	token: string,
	request: (url: string, options: RequestInit) => Promise<Response> = fetch,
): ReadActions {
	return async (path) => {
		if (!apiUrl.startsWith("https://") || !token) throw new Error("GitHub Actions API access unavailable");
		const response = await request(`${apiUrl.replace(/\/$/, "")}/${path}`, {
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
			},
			redirect: "error",
			signal: AbortSignal.timeout(10_000),
		});
		if (!response.ok) throw new Error(`GitHub Actions API returned ${response.status}`);
		return await response.json();
	};
}
