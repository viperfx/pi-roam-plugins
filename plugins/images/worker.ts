import { dirname } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { type Context, contribute, defineFacet, invalid, map, unknown } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { defineExtension, type ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { HELP_TOOL, PROCESS_TOOL, ProcessInput, ProcessResult } from "./contract.ts";
import { HelpInput, help } from "./help.ts";
import { MAGICK_TOOL, MagickInput, MagickResult, magickImage } from "./magick-job.ts";
import { imagesPlugin } from "./plugin.ts";
import { processImage } from "./process.ts";
import { codecRunner, magickRunner } from "./run-codec.ts";
import { SessionFiles } from "./session-files.ts";

export default defineFacet((host) => {
	contribute(host, imagesPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);
		let busy = false;
		async function withFiles<T>(
			env: ExecutionEnv | undefined,
			key: ConversationKey,
			ctx: Context,
			task: (files: SessionFiles) => Promise<T>,
		) {
			if (busy) throw invalid("args", "One image job is already running in this session");
			const here = harness.value;
			if (!env || !here || here.closing)
				throw invalid("args", "Images requires Work on the active session machine and a working folder");
			busy = true;
			try {
				const cwd = env.cwd;
				const environment = env.id;
				const captured = await here.location(key, ctx);
				if (!captured) throw Error("Images requires an active working folder");
				const assertCurrent = async () => {
					ctx.abortSignal?.throwIfAborted();
					const location = await here.location(key, ctx);
					if (
						harness.value !== here ||
						here.closing ||
						location?.machine !== captured.machine ||
						location.folder !== captured.folder
					) {
						throw Error("The conversation moved or closed during image processing");
					}
					const fresh = await here.env(location, ctx);
					ctx.abortSignal?.throwIfAborted();
					if (!fresh || fresh.id !== environment || fresh.cwd !== cwd || env.cwd !== cwd)
						throw Error("The session execution environment changed");
				};
				await assertCurrent();
				return await task(await SessionFiles.open(env, ctx, assertCurrent));
			} catch (error) {
				ctx.abortSignal?.throwIfAborted();
				throw invalid(
					"args",
					error instanceof Error && !("code" in error)
						? error.message
						: "Could not process or write the workspace image",
				);
			} finally {
				busy = false;
			}
		}

		const helpTool = defineTool({
			name: HELP_TOOL,
			description:
				"Find image edits, format support, limits and recipes. Set scope to magick for the paged primitive inventory, or request details for one primitive. Does not read or write files.",
			parameters: HelpInput,
			structuredOutputSchema: map(unknown()),
			replay: "safe",
			async execute(args) {
				try {
					return answered(help(args));
				} catch (error) {
					throw invalid("args", error instanceof Error ? error.message : "Could not describe image tools");
				}
			},
		});
		const processTool = defineTool({
			name: PROCESS_TOOL,
			description:
				"Inspect, transform, rasterise or animate images in the active working folder. Use image help for operation details and examples. Writes an output file unless inspecting; replacing a file requires explicit overwrite.",
			parameters: ProcessInput,
			structuredOutputSchema: ProcessResult,
			replay: "unsafe",
			async execute(args, api, ctx) {
				return answered(
					await withFiles(api.env, conversationKey(api.conversationId), ctx, (files) =>
						processImage(args, files, codecRunner(dirname(pluginFile("package.json")))),
					),
				);
			},
		});
		const magickTool = defineTool({
			name: MAGICK_TOOL,
			description:
				"Run up to 12 supported ImageMagick primitives on bounded workspace inputs or a generated canvas. Discover exact names and argument schemas via image help. A transforming pipeline requires one explicit output; a read-only one does not write.",
			parameters: MagickInput,
			structuredOutputSchema: MagickResult,
			replay: "unsafe",
			async execute(args, api, ctx) {
				const result = await withFiles(api.env, conversationKey(api.conversationId), ctx, (files) =>
					magickImage(args, files, magickRunner(dirname(pluginFile("package.json")))),
				);
				ctx.abortSignal?.throwIfAborted();
				return result.ok ? answered(result) : { ...answered(result), isError: true };
			},
		});
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: imagesPlugin.id("extension"),
				namespace: {
					name: "rcarmo__images__tools",
					description: "Offline deterministic image manipulation and inspection.",
				},
				tools: [helpTool, processTool, magickTool],
			}),
		]);
	});
});
