const WORKFLOW_PATH = ".github/workflows/build.yml";
export const PUSH_VALIDATION_MARKER = "Confirm validated main snapshot";
const FULL_CHECK = "Validate catalog, manifests, TypeScript, and Biome";
const SITE_CHECK = "Validate catalogue metadata for the site";
const REPO_TESTS = "Build the catalogue and run repository and site tests";
const PLUGIN_TESTS = "Run plugin test suites";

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

function checkedPushAttempt(entries: unknown, runId: number, attempt: number, head: string): boolean {
	const { total_count: totalCount, jobs } = record(entries);
	// The workflow has at most seven jobs. A truncated API response or partial rerun
	// with missing evidence is deliberately not combined with a different attempt.
	if (!Array.isArray(jobs) || jobs.length !== totalCount) return false;
	const all = jobs.map(record);
	if (all.some((job) => job.run_id !== runId || job.run_attempt !== attempt || job.head_sha !== head)) return false;
	const deploy = all.find((job) => job.name === "deploy");
	if (!deploy || !succeeded(deploy) || !ran(deploy, PUSH_VALIDATION_MARKER)) return false;
	const build = all.find((job) => job.name === "build");
	if (!build || !succeeded(build) || !ran(build, REPO_TESTS)) return false;

	const full = ran(build, FULL_CHECK);
	const siteOnly = ran(build, SITE_CHECK);
	if (full === siteOnly) return false;
	const shards = all.filter((job) => typeof job.name === "string" && job.name.startsWith("Plugin tests (shard "));
	return siteOnly
		? shards.every((job) => job.status === "completed" && job.conclusion === "skipped")
		: shards.length > 0 && shards.every((job) => succeeded(job) && ran(job, PLUGIN_TESTS));
}

/** A successful push attempt that reached the gated validation marker, not merely a green workflow. */
export async function lastValidatedMainPush(repository: string, read: ReadActions): Promise<string | undefined> {
	if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) return;
	const api = `repos/${repository}/actions`;
	try {
		const runs = record(
			await read(`${api}/workflows/build.yml/runs?branch=main&event=push&status=success&per_page=1`),
		);
		const run = record(Array.isArray(runs.workflow_runs) ? runs.workflow_runs[0] : undefined);
		if (
			run.path !== WORKFLOW_PATH ||
			run.event !== "push" ||
			run.head_branch !== "main" ||
			run.status !== "completed" ||
			run.conclusion !== "success" ||
			record(run.repository).full_name !== repository ||
			record(run.head_repository).full_name !== repository ||
			!isCommitSha(run.head_sha) ||
			!id(run.id) ||
			!id(run.run_attempt)
		)
			return;

		// Use this exact attempt. Historical versions of the workflow lack the marker,
		// so a green docs-only run from before the guarded diff cannot seed the baseline.
		const jobs = await read(`${api}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
		return checkedPushAttempt(jobs, run.id, run.run_attempt, run.head_sha) ? run.head_sha : undefined;
	} catch {
		// Unavailable or unreadable Actions history makes the caller test everything.
		return undefined;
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
