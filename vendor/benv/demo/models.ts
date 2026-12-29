// Pi Roam's scripted test models with a script for each conversation, so that a demo's orchestrator and each of its
// threads say their own lines. No real model runs, and the model is named "Demo model" wherever Pi shows a name.
import assert from "node:assert/strict";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";

export const MODELS = "benv.demo-models";

/** The scripts by conversation: `main`, else the words before the colon in the thread's task. */
export type Scripts = Readonly<Record<string, readonly string[]>>;

/** `scripts` as the provider takes them: one JSON text, cut into the lengths a script's line may have. */
export const pieces = (scripts: Scripts): string[] => JSON.stringify(scripts).match(/[\s\S]{1,9000}/g) ?? [];

/** Writes the plugin to `dir`. */
export async function demoModels(dir: string): Promise<string> {
	await cp(TEST_MODEL_PROVIDER, dir, { recursive: true });
	const change = async (name: string, from: string, to: string) => {
		const code = await readFile(join(dir, name), "utf8");
		assert.ok(code.includes(from), `${name} of the scripted models is another now`);
		await writeFile(
			join(dir, name),
			code.replace(from, () => to),
		);
	};
	await change("plugin.json", '"pi.test-model-provider"', `"${MODELS}", "version": "0.0.1"`);
	await change("contract.ts", 'plugin("pi.test-model-provider")', `plugin("${MODELS}")`);
	await change("contract.ts", "name: id,", 'name: "Demo model",');
	await change(
		"worker.ts",
		"faux.setResponses([",
		`const asked = JSON.stringify(context.messages.find(({ role }) => role === "user")?.content ?? "");
			const scripts = JSON.parse(script.join("")) as Record<string, string[]>;
			script.splice(0, script.length, ...(scripts[Object.keys(scripts).find((key) => asked.includes(key + ":")) ?? "main"] ?? []));
			faux.setResponses([`,
	);
	return dir;
}
