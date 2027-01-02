import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isComponentDirectory } from "../site/component-directories.ts";
import { assertLockObject, compareLockClosure, parseBunLock } from "./bun-lock-closure.ts";

type ReadGit = (...args: string[]) => string | undefined;

/** Files and package roots actually reached from the production and test entries.
 * Do not traverse plugin consumers: usage and rank are publication snapshots. */
export function catalogueInputsAt(git: ReadGit, commit: string) {
	const tree = git("ls-tree", "-r", "--name-only", "-z", commit, "--");
	if (tree === undefined) throw new Error(`Cannot read catalogue input tree at ${commit}`);
	const files = new Set(tree.split("\0").filter(Boolean));
	const scanners = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };
	const walk = (entries: readonly string[]) => {
		const visited = new Set<string>();
		const packages = new Set<string>();
		const visit = (file: string) => {
			if (visited.has(file)) return;
			visited.add(file);
			if (!/\.(?:css|[cm]?[jt]sx?)$/u.test(file)) return;
			const text = git("show", `${commit}:${file}`);
			if (text === undefined) throw new Error(`Cannot read catalogue input ${file} at ${commit}`);
			const local = (name: string) => {
				const path = posix.join(posix.dirname(file), name.split(/[?#]/u)[0]!);
				const stem = path.replace(/\.jsx?$/u, "");
				const target = [path, `${stem}.ts`, `${stem}.tsx`, `${path}/index.ts`].find((item) => files.has(item));
				if (target) visit(target);
			};
			const specifier = (name: string) => {
				if (/^\.\.?\//u.test(name)) return local(name);
				if (name.startsWith("node:") || name.startsWith("bun:")) return;
				const root = /^(?:@[\w.-]+\/)?[\w.-]+(?=\/|$)/u.exec(name)?.[0];
				if (!root) throw new Error(`Unrecognised catalogue import ${name} in ${file}`);
				packages.add(root);
			};
			if (file.endsWith(".css")) {
				const css = text.replace(/\/\*[\s\S]*?\*\//gu, "");
				for (const [, name] of css.matchAll(/@import\s+(?:url\(\s*)?["']?([^"'\s);]+)/gu)) specifier(name!);
				for (const [, name] of css.matchAll(/url\(\s*["']?([^"'\s);]+)/gu)) local(name!);
			} else {
				const scanner = /\.[jt]sx$/u.test(file) ? scanners.tsx : scanners.ts;
				let imports: ReturnType<Bun.Transpiler["scanImports"]>;
				try {
					imports = scanner.scanImports(text.replace(/^#![^\r\n]*/, ""));
				} catch (error) {
					throw new Error(`Cannot scan catalogue imports in ${file} at ${commit}`, { cause: error });
				}
				for (const { path } of imports) specifier(path);
				for (const [, name] of text.matchAll(/\b(?:require|import\.meta)\.resolve\(["']([^"']+)["']\)/gu))
					specifier(name!);
			}
		};
		for (const entry of entries) if (files.has(entry)) visit(entry);
		return { visited, packages };
	};
	const preview = [...files].filter((file) => {
		const match = /^shared\/([^/]+)\/preview\/(?:index\.ts|client\.ts|style\.css)$/u.exec(file);
		return match && isComponentDirectory(match[1]!);
	});
	const output = walk(["build.ts", ...preview, "scripts/site/examples.ts", "scripts/site/pane.css"]);
	if (output.visited.has("scripts/site/components.ts")) {
		// CSS passed as a string to Bun.build, licence files read from node_modules,
		// and JSX's implicit runtime do not all occur in static import statements.
		for (const name of [
			"@earendil-works/design-tokens",
			"@earendil-works/elanor-react",
			"@earendil-works/elanor-markdown",
			"@earendil-works/elanor-icons-react",
			"react",
		])
			output.packages.add(name);
	}
	const test = walk(["site-layout.test.ts"]);
	if (test.visited.has("site-layout.test.ts")) test.packages.add("@biomejs/biome");
	return { output, test };
}

function manifest(text: string) {
	const value = assertLockObject(JSON.parse(text), "catalogue root manifest");
	if (typeof value.name !== "string") throw new Error("Catalogue root manifest has no name");
	return value;
}

/** Compare the packages resolved at the two Git endpoints, including their peers
 * and transitives. A moved but otherwise identical resolution is not new input. */
export function catalogueDependencyImpact(
	git: ReadGit,
	base: string,
	head: string,
	before: ReturnType<typeof catalogueInputsAt>,
	after: ReturnType<typeof catalogueInputsAt>,
) {
	const blob = (commit: string, path: string) => {
		const text = git("show", `${commit}:${path}`);
		if (text === undefined) throw new Error(`Missing ${path} at ${commit}`);
		return text;
	};
	try {
		const oldLock = parseBunLock(blob(base, "bun.lock"), "catalogue");
		const newLock = parseBunLock(blob(head, "bun.lock"), "catalogue");
		const oldManifest = manifest(blob(base, "package.json"));
		const newManifest = manifest(blob(head, "package.json"));
		const verify = (roots: Set<string>, lock: typeof oldLock, manifest: Record<string, unknown>) => {
			const complete = compareLockClosure(lock.rows, lock.rows, "catalogue");
			const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].map((key) => [
				assertLockObject(manifest[key] ?? {}, `manifest ${key}`),
				assertLockObject(lock.root[key] ?? {}, `root lock ${key}`),
			]);
			for (const name of roots) {
				if (!Object.hasOwn(lock.rows, name)) throw new Error(`Missing hoisted catalogue dependency ${name}`);
				for (const [declared, locked] of fields) {
					if (
						declared![name] !== locked![name] ||
						(declared![name] !== undefined && typeof declared![name] !== "string")
					) {
						throw new Error(`Root manifest and lock disagree on catalogue dependency ${name}`);
					}
				}
				complete(name, name, true);
			}
		};
		verify(new Set([...before.output.packages, ...before.test.packages]), oldLock, oldManifest);
		verify(new Set([...after.output.packages, ...after.test.packages]), newLock, newManifest);
		const differs = (a: Set<string>, b: Set<string>) => {
			const changed = compareLockClosure(oldLock.rows, newLock.rows, "catalogue");
			return !isDeepStrictEqual(a, b) || [...a].some((name) => changed(name, name, true));
		};
		const config = (root: Record<string, unknown>) =>
			["type", "imports", "patchedDependencies", "overrides", "resolutions", "catalog", "catalogs"].map(
				(key) => root[key],
			);
		const output =
			!isDeepStrictEqual(oldLock.config, newLock.config) ||
			!isDeepStrictEqual(config(oldManifest), config(newManifest)) ||
			differs(before.output.packages, after.output.packages);
		const tests = (root: Record<string, unknown>) => {
			const scripts = assertLockObject(root.scripts ?? {}, "catalogue scripts");
			return [scripts["test:site"], scripts["check:site"]];
		};
		return {
			output,
			test:
				differs(before.test.packages, after.test.packages) ||
				!isDeepStrictEqual(tests(oldManifest), tests(newManifest)),
		};
	} catch (error) {
		throw new Error(
			`Cannot prove catalogue dependency impact from ${base} to ${head}: ${error instanceof Error ? error.message : String(error)}. Check the committed package.json and frozen bun.lock endpoints.`,
			{ cause: error },
		);
	}
}
