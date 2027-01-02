// Stage the plugin in a catalogue-shaped test source (`plugins/` and `shared/`), with the editor packages the web
// facet bundles copied into the stage's own `node_modules` (the staged copy resolves nothing from this checkout).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";

const EDITOR_PACKAGES = ["@codemirror", "@lezer", "@marijn", "crelt", "style-mod", "w3c-keyname"];

export async function stageWebhooks(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "roam-webhooks-plugin-"));
	try {
		await stagePlugin(root, "webhooks", EDITOR_PACKAGES);
		return root;
	} catch (error) {
		await rm(root, { force: true, recursive: true });
		throw error;
	}
}
