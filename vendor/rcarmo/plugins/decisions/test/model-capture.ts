import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Test-only worker hook: capture just the synthetic decision inputs sent to the faux models. */
export async function stageModelCapture(root: string) {
	const path = join(root, "captured.ndjson");
	const pluginDir = join(root, "capture");
	await mkdir(pluginDir);
	await writeFile(
		join(pluginDir, "plugin.json"),
		JSON.stringify({
			name: "rcarmo.decisionscapture",
			version: "0.1.0",
			title: "Decision capture fixture",
			description: "Captures synthetic model input.",
			requires: ["pi.harness"],
			default: "off",
		}),
	);
	await writeFile(
		join(pluginDir, "plugin.ts"),
		'import { plugin } from "@earendil-works/pi-roam/v1";\nexport const capturePlugin = plugin("rcarmo.decisionscapture");\n',
	);
	await writeFile(
		join(pluginDir, "worker.ts"),
		`
import { appendFileSync } from "node:fs";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { capturePlugin } from "./plugin.ts";
export default defineFacet((_host, self) => self.contribute(HarnessPlugins, [defineExtension({
  name: capturePlugin.id("hook"), hooks: [hook(GenerationTask, {
    async beforeRequest(request, api, ctx) {
      const messages = request.messages.flatMap((message) => message.role !== "user" || !Array.isArray(message.content) ? [] :
        message.content.some((part) => part.type === "text" && part.text.startsWith("Decision request ")) ? [message.content] : []);
      if (messages.length) appendFileSync(${JSON.stringify(path)}, JSON.stringify({ conversation: String(api.conversationId), messages }) + "\\n");
      const last = request.messages.findLast((message) => message.role === "user");
      if (last && Array.isArray(last.content) && last.content.some((part) => part.type === "text" && part.text === "Hold before generation.")) {
        appendFileSync(${JSON.stringify(path)}, '{"hold":true}\\n');
        if (!ctx.abortSignal?.aborted) await new Promise((resolve) => ctx.abortSignal?.addEventListener("abort", resolve, { once: true }));
      }
      return undefined;
    },
  })],
})]));
`,
	);
	return {
		pluginDir,
		captured: async (): Promise<
			{ conversation?: string; messages?: { type: string; text?: string }[][]; hold?: boolean }[]
		> => {
			const log = await readFile(path, "utf8").catch(() => "");
			return log
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		},
	};
}
