import { type Context, contribute, defineFacet, invalid } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { defineExtension, type ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	REWRITE_TOOL,
	RewriteInput,
	RewriteResult,
	SCAN_TOOL,
	ScanInput,
	ScanResult,
	SEARCH_TOOL,
	SearchInput,
	SearchResult,
} from "./contract.ts";
import { AstGrep } from "./engine.ts";
import { astgrepPlugin } from "./plugin.ts";

export default defineFacet((host) => {
	contribute(host, astgrepPlugin.id("tools"), (self) => {
		const harness = self.registry(SessionHarness);
		let busy = false;

		// The tools only run where the agents hold Work: `api.env` is the session
		// machine's environment, and the conversation must stay on that machine
		// and folder for the whole call, exactly as Images requires.
		async function withAstGrep<T>(
			env: ExecutionEnv | undefined,
			key: ConversationKey,
			ctx: Context,
			task: (astgrep: AstGrep) => Promise<T>,
		): Promise<T> {
			if (busy) throw invalid("args", "One ast-grep job is already running in this session");
			const here = harness.value;
			if (!env || !here || here.closing) {
				throw invalid("args", "ast-grep requires Work on the active session machine and a working folder");
			}
			busy = true;
			try {
				const cwd = env.cwd;
				const environment = env.id;
				const captured = await here.location(key, ctx);
				if (!captured) throw Error("ast-grep requires an active working folder");
				const assertCurrent = async () => {
					ctx.abortSignal?.throwIfAborted();
					const location = await here.location(key, ctx);
					if (
						harness.value !== here ||
						here.closing ||
						location?.machine !== captured.machine ||
						location.folder !== captured.folder
					) {
						throw Error("The conversation moved or closed during the ast-grep job");
					}
					const fresh = await here.env(location, ctx);
					ctx.abortSignal?.throwIfAborted();
					if (!fresh || fresh.id !== environment || fresh.cwd !== cwd || env.cwd !== cwd) {
						throw Error("The session execution environment changed");
					}
				};
				await assertCurrent();
				return await task(await AstGrep.open(env, ctx, assertCurrent));
			} catch (error) {
				ctx.abortSignal?.throwIfAborted();
				throw invalid(
					"args",
					error instanceof Error && !("code" in error)
						? error.message
						: "ast-grep could not complete on the session machine",
				);
			} finally {
				busy = false;
			}
		}

		const searchTool = defineTool({
			name: SEARCH_TOOL,
			description:
				"Structural code search with ast-grep on the session machine, confined to the working folder. " +
				"Pattern uses meta-variables such as foo($A). Read-only; bounded matches. Requires ast-grep installed on that machine.",
			parameters: SearchInput,
			structuredOutputSchema: SearchResult,
			replay: "safe",
			async execute(args, api, ctx) {
				return answered(
					await withAstGrep(api.env, conversationKey(api.conversationId), ctx, (astgrep) => astgrep.search(args)),
				);
			},
		});
		const scanTool = defineTool({
			name: SCAN_TOOL,
			description:
				"Scan the working folder with inline ast-grep YAML rules on the session machine. Read-only: a rule fix is " +
				"previewed as a replacement, never applied. Bounded matches. Requires ast-grep installed on that machine.",
			parameters: ScanInput,
			structuredOutputSchema: ScanResult,
			replay: "safe",
			async execute(args, api, ctx) {
				return answered(
					await withAstGrep(api.env, conversationKey(api.conversationId), ctx, (astgrep) => astgrep.scan(args)),
				);
			},
		});
		const rewriteTool = defineTool({
			name: REWRITE_TOOL,
			description:
				"Rewrite matched code with ast-grep on the session machine. Defaults to dryRun: true, returning a bounded " +
				"preview without writing. Pass dryRun: false to apply, bounded to 64 files and 512 replacements inside the working folder.",
			parameters: RewriteInput,
			structuredOutputSchema: RewriteResult,
			replay: "unsafe",
			async execute(args, api, ctx) {
				return answered(
					await withAstGrep(api.env, conversationKey(api.conversationId), ctx, (astgrep) => astgrep.rewrite(args)),
				);
			},
		});
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: astgrepPlugin.id("extension"),
				namespace: {
					name: "rcarmo__astgrep__code",
					description: "Structural AST search, rule scanning and rewrites with ast-grep.",
				},
				tools: [searchTool, scanTool, rewriteTool],
			}),
		]);
	});
});
