import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";

/** Reverse edges keyed by repository-relative paths or plugin/shared component directories. */
export type PluginDependencies = ReadonlyMap<string, ReadonlySet<string>>;

export function dependencyUnit(path: string): string {
	return /^(plugins|shared)\/[^/]+(?=\/)/.exec(path)?.[0] ?? path;
}

const sourceFile = /\.[cm]?[jt]sx?$|\.css$/;
const manifestFile = /^plugins\/[^/]+\/(package|plugin)\.json$/;
const rooted = /^(?:assets|demo-data|plugins|scripts|shared|tools)\//;
const local = /^\.\.?\//;
const moduleSuffixes = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".json", ".css"];

/** Discover consumers from the checked-out Git index, including test and fixture sources. */
export async function readPluginDependencies(
	cwd: string,
	allSlugs: readonly string[],
	changedFiles: readonly string[] = [],
): Promise<PluginDependencies | undefined> {
	const git = Bun.spawnSync(["git", "ls-files", "--stage", "-z"], { cwd, stderr: "ignore" });
	if (git.exitCode !== 0) return;
	const paths = new Set(changedFiles);
	const sources: string[] = [];
	for (const entry of git.stdout.toString().split("\0").filter(Boolean)) {
		const match = /^(100644|100755|120000|160000) [0-9a-f]+ 0\t([\s\S]+)$/.exec(entry);
		if (!match) return; // E.g. an index with unresolved merges is not a usable graph.
		const mode = match[1];
		const path = match[2]!;
		paths.add(path);
		if (!sourceFile.test(path) && !manifestFile.test(path)) continue;
		if (mode !== "100644" && mode !== "100755") return;
		sources.push(path);
	}

	const packages = new Map<string, string>();
	const slugs = new Set(allSlugs);
	for (const path of paths) {
		const slug = /^plugins\/([a-z][a-z0-9]*)(?:\/|$)/.exec(path)?.[1];
		if (slug) slugs.add(slug); // Allow imports of removed packages to identify surviving consumers.
	}
	for (const slug of slugs) {
		packages.set(`@rcarmo/pi-roam-plugin-${slug}`, `plugins/${slug}`);
		packages.set(`pi-roam-${slug}`, `plugins/${slug}`);
		packages.set(`rcarmo.${slug}`, `plugins/${slug}`);
	}

	const reverse = new Map<string, Set<string>>();
	const add = (input: string, consumer: string) => {
		if (input === consumer) return;
		const users = reverse.get(input) ?? new Set<string>();
		users.add(consumer);
		reverse.set(input, users);
	};
	const directories = new Set<string>();
	for (const path of paths) {
		for (let parent = posix.dirname(path); parent.includes("/"); parent = posix.dirname(parent)) {
			directories.add(parent);
		}
	}
	const pathReference = (text: string, source: string, consumer: string) => {
		const path = posix
			.normalize(local.test(text) ? posix.join(posix.dirname(source), text) : text)
			.replace(/\/$/, "");
		const record = (input: string) => {
			add(input, consumer);
			add(dependencyUnit(input), consumer);
		};
		if (directories.has(path)) record(path);
		if (paths.has(path)) record(path);
		// Check both an exact file and extensionless imports. TypeScript can resolve a
		// .js specifier to a .ts source even when no checked-in JavaScript exists.
		const stem = path.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
		for (const suffix of moduleSuffixes) {
			if (paths.has(stem + suffix)) record(stem + suffix);
			const index = `${path}/index${suffix}`;
			if (paths.has(index)) record(index);
		}
	};
	const reference = (text: string, source: string, consumer: string) => {
		const specifier = text.split(/[?#]/, 1)[0]!;
		if (local.test(specifier) || rooted.test(specifier)) {
			pathReference(specifier, source, consumer);
			return;
		}
		const packageName = specifier.startsWith("@") ? specifier.split("/", 2).join("/") : specifier.split("/", 1)[0]!;
		const contract = /^rcarmo\.[a-z][a-z0-9]*(?=\.|$)/.exec(packageName)?.[0];
		const workspace = packages.get(packageName) ?? (contract && packages.get(contract));
		if (workspace) add(workspace, consumer);
	};

	try {
		const sourceText = new Map<string, string>();
		// Bound the number of simultaneous file reads in larger catalogue checkouts.
		for (let i = 0; i < sources.length; i += 64) {
			await Promise.all(
				sources.slice(i, i + 64).map(async (path) => sourceText.set(path, await readFile(join(cwd, path), "utf8"))),
			);
		}
		for (const [path, text] of sourceText) {
			if (!manifestFile.test(path)) continue;
			const manifest = JSON.parse(text);
			if (typeof manifest.name !== "string") return;
			packages.set(manifest.name, dependencyUnit(path));
		}

		const ts = new Bun.Transpiler({ loader: "ts" });
		const tsx = new Bun.Transpiler({ loader: "tsx" });
		const js = new Bun.Transpiler({ loader: "js" });
		const jsx = new Bun.Transpiler({ loader: "jsx" });
		for (const [path, text] of sourceText) {
			const consumer = dependencyUnit(path);
			if (manifestFile.test(path)) {
				const manifest = JSON.parse(text);
				for (const name of (manifest.requires as string[] | undefined) ?? []) reference(name, path, consumer);
				for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
					for (const [name, specifier] of Object.entries(manifest[key] ?? {})) {
						reference(name, path, consumer);
						if (typeof specifier === "string" && /^(?:file|link|workspace):\.\.?\//.test(specifier)) {
							reference(specifier.slice(specifier.indexOf(":") + 1), path, consumer);
						} else if (
							typeof specifier === "string" &&
							specifier.startsWith("workspace:") &&
							!packages.has(name)
						) {
							return; // Don't guess which plugin supplies an unrecognised workspace package.
						}
					}
				}
				continue;
			}
			if (!path.endsWith(".css")) {
				const transpiler = /\.[cm]?ts$/.test(path)
					? ts
					: path.endsWith(".tsx")
						? tsx
						: path.endsWith(".jsx")
							? jsx
							: js;
				const source = text.replace(/^#![^\n]*\n/, "");
				for (const entry of transpiler.scanImports(source)) reference(entry.path, path, consumer);
			}
			// Test runners load these files without source imports.
			if (/\.test\.tsx?$/.test(path)) {
				for (const [, list] of text.matchAll(/^\/\/ roam-test: (?:server|plugins) (.+)$/gm)) {
					for (const input of list!.trim().split(/\s+/)) reference(input, path, consumer);
				}
				const preferences = /^\/\/ catalogue-test: preferences(?: ([a-z0-9]+))?$/m.exec(text);
				if (preferences) {
					add("scripts/lib/stage-test-preferences.ts", consumer);
					if (preferences[1]) add(`plugins/${preferences[1]}`, consumer);
				} else if (/^\/\/ catalogue-test: server$/m.test(text)) {
					add("scripts/lib/stage-plugin.ts", consumer);
				}
			}
			// Scan path and contract literals too: scanImports omits type-only imports,
			// CSS references, and assets/fixtures read with new URL or filesystem APIs.
			for (const [, , literal] of text.matchAll(/(["'`])([^\s"'`<>\\]+)\1/g)) reference(literal!, path, consumer);
			for (const [, , literal] of text.matchAll(
				/(["'`])((?:\.\.?\/|(?:assets|demo-data|plugins|scripts|shared|tools)\/)[^\r\n"'`<>\\]*[ \t][^\r\n"'`<>\\]*)\1/g,
			)) {
				reference(literal!, path, consumer);
			}
			for (const [, prefix] of text.matchAll(/`((?:\.\.?\/|(?:plugins|shared|tools)\/)[^\s`$]+\/)\$\{/g)) {
				reference(prefix!, path, consumer);
			}
			if (path.endsWith(".css")) {
				for (const [, url] of text.matchAll(/(?:url\(\s*|@import\s+)["']?([^\s"')]+)["']?/g)) {
					if (!/^(?:[\w+.-]+:|\/|#)/.test(url!)) reference(local.test(url!) ? url! : `./${url}`, path, consumer);
				}
			}
			// Common split root-relative fixtures, e.g. join(repo, "shared", "thing", "fixture.json").
			for (const [, segments] of text.matchAll(
				/((?:["'](?:assets|demo-data|plugins|scripts|shared|tools)["'])(?:\s*,\s*["'][\w./-]+["'])+)/g,
			)) {
				const joined = [...segments!.matchAll(/["']([\w./-]+)["']/g)].map((s) => s[1]).join("/");
				reference(joined, path, consumer);
			}
		}
		return reverse;
	} catch {
		return undefined;
	}
}
