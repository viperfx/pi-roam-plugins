import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";

/** Stage `rcarmo.mindmap` in isolation with its local `yaml` runtime package. */
export async function stageMindmap() {
	const root = await mkdtemp(join(tmpdir(), "mindmap-stage-"));
	const close = () => rm(root, { force: true, recursive: true });
	try {
		const plugin = await stagePlugin(root, "mindmap");
		const repoModules = fileURLToPath(new URL("../../../node_modules/", import.meta.url));
		await mkdir(join(plugin, "node_modules"), { recursive: true });
		await cp(join(repoModules, "yaml"), join(plugin, "node_modules", "yaml"), {
			recursive: true,
			dereference: true,
		});
		return { root, plugin, close };
	} catch (error) {
		await close();
		throw error;
	}
}
