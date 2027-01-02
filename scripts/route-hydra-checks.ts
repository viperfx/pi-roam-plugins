#!/usr/bin/env bun
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hydraLockChanged } from "./lib/hydra-lock-impact.ts";
import { isCommitSha } from "./lib/main-push-baseline.ts";

const nativeFiles = new Set([
	"BUN_VERSION",
	"NODE_VERSION",
	"LICENSE",
	"bunfig.toml",
	"shared/resource-dashboard/refresh.ts",
	"plugins/hydra/plugin.json",
	"plugins/hydra/package.json",
	"plugins/hydra/skills/hydra-provision/SKILL.md",
	"plugins/hydra/invite.ts",
	"plugins/hydra/grants.ts",
	"plugins/hydra/relay.ts",
	"plugins/hydra/release-download.ts",
	"plugins/hydra/setup.ts",
	"plugins/hydra/metrics.ts",
	"plugins/hydra/metrics.server.ts",
	"plugins/hydra/plugin.ts",
	"plugins/hydra/connector.ts",
	"plugins/hydra/contract.ts",
	"plugins/hydra/messages.ts",
	"plugins/hydra/transport.ts",
]);
for (const file of [
	"Cargo.toml",
	"Cargo.lock",
	"build.rs",
	"LICENSE.pi-env",
	"pack.sh",
	"release.mjs",
	"smoke.mjs",
	"contract.ts",
	"install.sh",
	"run-env",
	"pi-hydra.service",
	"pi-hydra-env.socket",
	"pi-hydra-env@.service",
])
	nativeFiles.add(`tools/hydra/${file}`);

export function planHydraChecks(files: readonly string[], nativeDependencyChange = false) {
	const native =
		nativeDependencyChange ||
		files.some(
			(file) =>
				nativeFiles.has(file) || /^tools\/hydra\/(?:src|examples|android|release-licenses|\.cargo)\//u.test(file),
		);
	const tooling =
		native ||
		files.some(
			(file) =>
				/^tools\/hydra\/(?:handoff[^/]*\.ts|test-[^/]*\.py|release\.test\.mjs)$/u.test(file) ||
				file === ".github/workflows/hydra.yml" ||
				file === "scripts/route-hydra-checks.ts" ||
				file === "scripts/lib/hydra-lock-impact.ts" ||
				file === "scripts/lib/bun-lock-closure.ts" ||
				file === "scripts/lib/main-push-baseline.ts" ||
				file.startsWith(".github/actions/setup-pinned-bun/") ||
				file.startsWith(".github/actions/install-frozen-bun/"),
		);
	return { native, tooling };
}

function manifestInputs(text: string) {
	const manifest = JSON.parse(text);
	if (!manifest || typeof manifest.name !== "string") throw new Error("Invalid root package.json for Hydra routing");
	// Hydra uses frozen, script-disabled install. Dependency rows are checked
	// independently in bun.lock; installation configuration is not ignored.
	const {
		scripts: _scripts,
		description: _description,
		homepage: _homepage,
		repository: _repository,
		keywords: _keywords,
		dependencies,
		devDependencies,
		optionalDependencies,
		peerDependencies,
		...config
	} = manifest;
	const hydra = (map: Record<string, string> | undefined) => {
		if (
			map !== undefined &&
			(!map ||
				Array.isArray(map) ||
				typeof map !== "object" ||
				Object.values(map).some((value) => typeof value !== "string"))
		) {
			throw new Error("Invalid root dependencies for Hydra routing");
		}
		return [map?.["@earendil-works/pi-env"], map?.["@earendil-works/pi-roam"]];
	};
	return [config, hydra(dependencies), hydra(devDependencies), hydra(optionalDependencies), hydra(peerDependencies)];
}

export function routeHydra(cwd: string, event: string, base: string, head: string) {
	if (event === "workflow_dispatch") return { native: true, tooling: true };
	if ((event !== "push" && event !== "pull_request") || !isCommitSha(base) || !isCommitSha(head))
		throw new Error("No verified Hydra routing endpoints");
	const git = (...args: string[]) => {
		const result = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
		if (result.exitCode !== 0)
			throw new Error(`Cannot read Hydra routing evidence: ${result.stderr.toString().trim()}`);
		return result.stdout.toString();
	};
	const ancestor = git("merge-base", "--all", base, head).trim();
	if (!isCommitSha(ancestor) || (event === "push" && ancestor !== base)) throw new Error("No unique Hydra diff base");
	if (git("rev-parse", "HEAD").trim() !== head) throw new Error("Hydra checkout does not match its routed source");
	const files = git("diff", "--no-renames", "--name-only", "-z", ancestor, head, "--").split("\0").filter(Boolean);
	const blob = (sha: string, file: string) => git("show", `${sha}:${file}`);
	let dependencyChange = false;
	if (files.includes("bun.lock"))
		dependencyChange = hydraLockChanged(blob(ancestor, "bun.lock"), blob(head, "bun.lock"));
	if (files.includes("package.json")) {
		const old = manifestInputs(blob(ancestor, "package.json"));
		const next = manifestInputs(blob(head, "package.json"));
		dependencyChange ||= !isDeepStrictEqual(old, next);
	}
	return planHydraChecks(files, dependencyChange);
}

if (import.meta.main) {
	const { EVENT_NAME = "", BASE_SHA = "", HEAD_SHA = "", GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
	const { native, tooling } = routeHydra(resolve(import.meta.dir, ".."), EVENT_NAME, BASE_SHA, HEAD_SHA);
	if (GITHUB_OUTPUT) await Bun.write(GITHUB_OUTPUT, `native=${native}\ntooling=${tooling}\n`);
	const reason = native
		? "Native archive inputs, operational dependency changes, or manual validation."
		: tooling
			? "Installer or release tooling only."
			: "No Hydra native or tooling inputs changed.";
	if (GITHUB_STEP_SUMMARY)
		await Bun.write(GITHUB_STEP_SUMMARY, `${reason}\nNative build: ${native}; tooling tests: ${tooling}\n`);
	console.log(reason);
}
