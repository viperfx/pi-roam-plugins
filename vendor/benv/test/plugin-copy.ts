// The plugin copied to a folder of its own for tests that build it. Pi Roam 1.12 refuses a built-in plugin's contract
// (`/v1/sessions`) as "outside the plugin's root" when the Pi under test lies in the plugin's own node_modules, as it
// does in this repository; from another folder it builds as in an installed Pi.
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const LEFT_OUT = new Set(["node_modules", "test", ".git"]);

/** A fresh copy's folder, and its removal. */
export async function pluginCopy(): Promise<{ readonly dir: string; readonly remove: () => Promise<void> }> {
	const base = await realpath(await mkdtemp(join(tmpdir(), "pi-projects-")));
	const dir = join(base, "pi-projects");
	await cp(ROOT, dir, { recursive: true, filter: (path) => path === ROOT || !LEFT_OUT.has(basename(path)) });
	return { dir, remove: () => rm(base, { recursive: true, force: true }) };
}
