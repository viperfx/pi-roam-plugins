// Pi Roam's scripted models with a script for each conversation, for tests where the orchestrator and its threads each say
// something else.
import assert from "node:assert/strict";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";

/** The models' plugin; a thing of its kind `.faux` takes the scripts as JSON, by key. */
export const MODELS = "benv.test-models";

/** The file with every request as the models got it: `{ key, messages }`. */
export const REQUESTS = "requests.jsonl";

/**
 * Pi Roam's scripted models with a script for each conversation, by the first word of its first message when that ends
 * with a colon, else `main`; an answer `fail` is an error of the model's. Every request is kept, a line each, in
 * `REQUESTS` of the folder.
 */
export async function modelsByTask(dir: string): Promise<string> {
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
	await change(
		"worker.ts",
		"import { defineFacet,",
		'import { appendFileSync } from "node:fs";\nimport { defineFacet,',
	);
	await change(
		"worker.ts",
		"faux.setResponses([",
		`const asked = JSON.stringify(context.messages.find(({ role }) => role === "user")?.content ?? "");
			const scripts = JSON.parse(script[0]!) as Record<string, string[]>;
			const key = Object.keys(scripts).find((one) => asked.includes(one + ":")) ?? "main";
			script.splice(0, script.length, ...(scripts[key] ?? []));
			appendFileSync(${JSON.stringify(join(dir, REQUESTS))}, JSON.stringify({ key, messages: context.messages }) + "\\n");
			if (script[Math.min(answered, script.length - 1)] === "fail") throw new Error("Out of credit");
			faux.setResponses([`,
	);
	return dir;
}
