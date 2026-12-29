#!/usr/bin/env bun
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isCommitSha, lastValidatedMainPush, type ReadActions, readActions } from "./lib/main-push-baseline.ts";

// Prose and static site changes use the catalogue workflow, not plugin integration suites.
const siteFiles = new Set([
	"AGENTS.md",
	"DESIGN.md",
	"PANE-CAPABILITIES.md",
	"PATCHES.md",
	"README.md",
	"build.ts",
	"site-layout.test.ts",
	"scripts/lib/catalog-order.ts",
	"scripts/lib/catalog-theme.ts",
	"scripts/lib/social-cards.ts",
	".pi/skills/plugin-docs/SKILL.md",
	"demo-data/README.md",
	"shared/README.md",
	"shared/saved-connection/credential-cleanup.md",
	"tools/hydra/README.md",
	"tools/hydra/forwarding.md",
	"tools/hydra/installation.md",
]);

function siteFile(file: string): boolean {
	// Hydra's plugin integration verifies this topic against the skill shipped in its archive.
	if (file === "plugins/hydra/docs/hydra-provision.md") return false;
	return (
		siteFiles.has(file) ||
		/^plugins\/[a-z][a-z0-9]*\/(?:(?:README|CHANGELOG)\.md|docs\/[^/]+\.md)$/.test(file) ||
		/^(docs|assets\/screenshots|scripts\/site)\//.test(file) ||
		/^shared\/[a-z][a-z0-9-]*\/(?:README\.md|preview\/(?:index\.ts|client\.ts|style\.css))$/.test(file)
	);
}

function isSiteOnly(files: readonly string[]): boolean {
	// A regeneration may accompany a docs edit. It still goes through check:catalog.
	// A catalog edit on its own or an unrecognised path is not a docs-only change.
	return files.some(siteFile) && files.every((file) => file === "catalog.json" || siteFile(file));
}

export function selectPluginsForChangedFiles(changedFiles: readonly string[], allSlugs: readonly string[]): string[] {
	if (!changedFiles.length) return [...allSlugs];
	if (isSiteOnly(changedFiles)) return [];
	const touched = new Set<string>();
	for (const file of changedFiles) {
		if (file === "catalog.json" || siteFile(file)) continue;
		const match = /^plugins\/([^/]+)\//.exec(file);
		if (match && allSlugs.includes(match[1]!)) {
			touched.add(match[1]!);
			continue;
		}
		return [...allSlugs];
	}
	return touched.size > 0 ? [...touched].sort() : [...allSlugs];
}

export function planPluginChecks(event: string, changedFiles: readonly string[], allSlugs: readonly string[]) {
	const selected = selectPluginsForChangedFiles(changedFiles, allSlugs);
	const siteOnly = isSiteOnly(changedFiles);
	// Keep the full integration suite on main whenever a runtime file changes.
	const plugins = event === "push" && !siteOnly ? allSlugs : selected;

	// Cap startup overhead on broad changes without running empty jobs on small PRs.
	const count = Math.min(4, plugins.length);
	const include = Array.from({ length: count }, (_, i) => ({
		shard: i + 1,
		plugins: plugins
			.slice(Math.ceil((i * plugins.length) / count), Math.ceil(((i + 1) * plugins.length) / count))
			.join(","),
	}));
	return { plugins: plugins.join(","), siteOnly, matrix: { include } };
}

export function diffRange(event: string, base: string, head: string): string | undefined {
	if (!isCommitSha(base) || !isCommitSha(head)) return;
	if (event === "pull_request") return `${base}...${head}`;
	if (event === "push") return `${base}..${head}`;
}

export async function changedFilesForEvent(
	cwd: string,
	{
		event,
		ref,
		repository,
		prBase,
		head,
	}: { event: string; ref: string; repository: string; prBase: string; head: string },
	read: ReadActions,
): Promise<string[]> {
	const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, stderr: "ignore" });
	let base = prBase;
	if (event === "push") {
		if (ref !== "refs/heads/main" || !isCommitSha(head)) return [];
		const checkout = git("rev-parse", "--verify", "HEAD");
		if (checkout.exitCode !== 0 || checkout.stdout.toString().trim() !== head) return [];
		// event.before may be a push that was cancelled, replaced, or failed. Only a
		// successfully checked ancestor can be the starting point for a docs-only push.
		const validated = await lastValidatedMainPush(repository, read);
		if (!validated || git("merge-base", "--is-ancestor", validated, head).exitCode !== 0) return [];
		base = validated;
	}
	const range = diffRange(event, base, head);
	if (!range) return [];
	// See both ends of a rename. NUL separates paths even when a name contains a newline.
	const diff = git("diff", "--no-renames", "--name-only", "-z", range, "--");
	return diff.exitCode === 0 ? diff.stdout.toString().split("\0").filter(Boolean) : [];
}

if (import.meta.main) {
	const root = resolve(import.meta.dir, "..");
	const entries = await readdir(join(root, "plugins"), { withFileTypes: true });
	const slugs = entries
		.filter((e) => e.isDirectory() && !e.name.startsWith("."))
		.map((e) => e.name)
		.sort();
	const {
		EVENT_NAME = "",
		PR_BASE_SHA = "",
		HEAD_SHA = "",
		GITHUB_REF = "",
		GITHUB_REPOSITORY = "",
		GITHUB_API_URL = "",
		GITHUB_ACTIONS_READ_TOKEN = "",
		GITHUB_OUTPUT,
	} = process.env;
	// Only the API request needs the token; don't pass it on to Git child processes.
	delete process.env.GITHUB_ACTIONS_READ_TOKEN;
	const files = await changedFilesForEvent(
		root,
		{ event: EVENT_NAME, ref: GITHUB_REF, repository: GITHUB_REPOSITORY, prBase: PR_BASE_SHA, head: HEAD_SHA },
		readActions(GITHUB_API_URL, GITHUB_ACTIONS_READ_TOKEN),
	);
	if (EVENT_NAME === "push" && !files.length) console.log("No usable validated main diff; running all plugin checks.");
	const { plugins, siteOnly, matrix } = planPluginChecks(EVENT_NAME, files, slugs);
	if (GITHUB_OUTPUT) {
		await Bun.write(
			GITHUB_OUTPUT,
			`plugins=${plugins}\nsite_only=${siteOnly}\ntest_matrix=${JSON.stringify(matrix)}\n`,
		);
	}
	console.log(siteOnly ? "Site only: repository tests and static build" : `Plugin checks: ${plugins}`);
}
