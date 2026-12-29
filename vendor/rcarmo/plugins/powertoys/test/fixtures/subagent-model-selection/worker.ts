import { allow, type Context, constant, defineFacet, deny, obj, opt, str, until } from "@earendil-works/pi-roam/v1";
import { ConversationKey, conversationId, conversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
	defineDoc,
	defineExtension,
	GenerationTask,
	hook,
	InboxDoc,
	type Task,
	type ToolRegistration,
} from "@earendil-works/pi-roam/v1/worker";
import { defineTool, HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { fixture, Gate } from "./contract.ts";

export const MODELS = "pi__providers__model_provider__models";
export const WAIT = "fixture__model_selection__wait";
const ScopeSize = defineDoc<{ periods: { since: number }[] }>({
	kind: "rcarmo.powertoys.subagent-model-scope",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ periods: [] }),
	checkpointWhen: () => false,
});

export default defineFacet((host, self) => {
	const releases = new Map<() => void, string | undefined>();
	async function hold(name: string | undefined, context: Context) {
		const gate = Promise.withResolvers<void>();
		const end = () => gate.resolve();
		releases.set(end, name);
		context.abortSignal?.addEventListener("abort", end, { once: true });
		try {
			await gate.promise;
		} finally {
			context.abortSignal?.removeEventListener("abort", end);
			releases.delete(end);
		}
	}
	host.serve(
		Gate,
		(_args, _principal, _admitted, object) => {
			const harness = object.registry(SessionHarness);
			const open = async (ctx: Parameters<typeof until>[2]) =>
				(await until(harness, (value) => value !== undefined, ctx))!;
			return {
				waiting: async ({ min, name }) =>
					[...releases.values()].filter((key) => name === undefined || name === key).length >= (min ?? 1),
				unblock: async ({ latest, name }) => {
					const found = [...releases].filter(([, key]) => name === undefined || name === key);
					if (latest) found.at(-1)?.[0]();
					else for (const [release] of found) release();
					return null;
				},
				branch: async (_args, ctx) =>
					(await open(ctx)).durable.commit(
						async (tx) => conversationKey((await tx.createConversation({ ownership: { kind: "ownerless" } })).id),
						ctx,
					),
				queued: async ({ conversation }, ctx) =>
					(await open(ctx)).durable.commit(async (tx) => {
						const { items } = await tx.doc(InboxDoc, conversationId(conversation));
						return items.flatMap((item) =>
							item.mode === "write" ? [] : [inputAuthor(item.entry)?.kind ?? "unknown"],
						);
					}, ctx),
				scopeSize: async ({ conversation }, ctx) =>
					(await (await open(ctx)).durable.snapshot(ScopeSize, conversationId(conversation), ctx))?.periods
						.length ?? 0,
			};
		},
		{
			admit: (_args, principal) => constant(principal.kind === "server" ? allow({}) : deny("test-only control")),
		},
	);
	self.contribute(HarnessPlugins, [
		defineExtension<ToolRegistration>({
			name: fixture.id("controls"),
			hooks: [
				hook(GenerationTask, {
					async onYield(message, _api, ctx) {
						if (message.content.some((piece) => piece.type === "text" && piece.text === "First final boundary."))
							await hold("final-boundary", ctx);
					},
				}),
			],
			tools: [
				defineTool({
					name: "fixture__model_selection__legacy_send",
					direct: true,
					description: "Create a native reporter without PowerToys, as if its worker facet had been off",
					parameters: obj({ to: ConversationKey, name: str() }),
					async execute({ to, name }, api, ctx) {
						const reporter = api.registry.task("pi.subagents.reporter");
						if (reporter === undefined) throw new Error("Native reporter not installed");
						const input = {
							to: conversationId(to),
							name,
							text: "Untracked synthetic delegation",
							first: false,
							author: {
								kind: "conversation",
								conversation: conversationKey(api.conversationId),
								name: "main",
								main: true,
							},
						} as const;
						await api.commit(
							(tx) =>
								tx.createTask(reporter as Task<typeof input, { phase: "deliver" }, unknown, object>, input, {
									ownership: { kind: "conversation" },
									conversationId: api.conversationId,
									background: true,
								}),
							ctx,
						);
						return { output: [{ type: "text", text: "Native reporter created" }] };
					},
				}),
				defineTool({
					name: WAIT,
					direct: true,
					description: "Hold the test run until follow-ups are queued",
					parameters: obj({ name: opt(str()) }),
					replay: "safe",
					execute: async ({ name }, _api, context) => {
						await hold(name, context);
						return { output: [{ type: "text", text: "Released" }] };
					},
				}),
			],
			wraps: [
				...["pi__subagents__tools__spawn", "pi__subagents__tools__update", "pi__subagents__tools__send"].map(
					(name) => ({
						kind: "tool" as const,
						tool: name,
						wrap: direct,
					}),
				),
				{
					kind: "tool",
					tool: MODELS,
					wrap: (tool) => ({
						...direct(tool),
						execute: async (args, api, ctx) =>
							(args as { query?: string }).query === "malformed"
								? {
										output: [{ type: "text", text: "unfiltered fixture sentinel" }],
										structuredOutput: { unexpected: true },
									}
								: tool.execute(args, api, ctx),
					}),
				},
			],
		}),
	]);
});

function direct(tool: ToolRegistration): ToolRegistration {
	const { deferred: _deferred, ...registration } = tool;
	return { ...registration, callers: ["model", "tools"] };
}
