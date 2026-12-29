import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** A catalog-shaped test source with one plugin. No other catalog plugin can satisfy its imports. */
export async function stagePlugin(
	root: string,
	slug: string,
	installedPackages: readonly string[] = [],
): Promise<string> {
	const { dependencies } = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
	const pluginDir = join(root, "plugins", slug);
	await mkdir(join(root, "plugins"), { recursive: true });
	await Promise.all([
		cp(join(repoRoot, "plugins", slug), pluginDir, {
			recursive: true,
			filter: (path) => basename(path) !== "node_modules",
		}),
		cp(join(repoRoot, "shared"), join(root, "shared"), { recursive: true }),
		...installedPackages.map((name) =>
			cp(join(repoRoot, "node_modules", name), join(root, "node_modules", name), {
				recursive: true,
				dereference: true,
			}),
		),
		writeFile(
			join(root, "package.json"),
			JSON.stringify({
				private: true,
				type: "module",
				dependencies,
				workspaces: ["plugins/*"],
				chord: { plugins: ["plugins/*"] },
			}),
		),
	]);
	return pluginDir;
}
