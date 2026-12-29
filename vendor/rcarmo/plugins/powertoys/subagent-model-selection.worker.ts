// Match tool actions to their active run's placed inputs; never infer a person from the transcript or viewers.
import {
	allow,
	type Context,
	checkValue,
	constant,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
	type SessionId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId, ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import {
	AgentDoc,
	chord,
	type HookApi,
	hook,
	type ToolExecutionResult,
	ToolTask,
	uuidv7,
	type Wrap,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { activeModelOrigin, SEND, SPAWN } from "./subagent-model-origin.worker.ts";
import {
	CheckSubagentSelection,
	type ModelSelectionAction,
	type ModelSelectionDecision,
	OfferedModelRows,
	SubagentSelectionEvidence,
	UnverifiedSelection,
} from "./subagent-model-selection.ts";

const MODEL_LIST = "pi__providers__model_provider__models";
const CONFIGURE = "pi__sessions__session__configure";
const CHILD_MODEL =
	"PowerToys could not verify the originating model selection. Ask the main agent to update your model.";
const UPDATE = "pi__subagents__tools__update";
const UNVERIFIED = "PowerToys could not verify the model selection for this subagent action. Try from a new message.";
const LIST_ERROR = {
	isError: true,
	output: [
		{
			type: "text" as const,
			text: "PowerToys could not verify the model selection for this list. Try from a new message.",
		},
	],
};
const CATALOG_ERROR = {
	isError: true,
	output: [{ type: "text" as const, text: "The model catalog is unavailable. Try again." }],
};
const EXCLUDED = "PowerToys refused this subagent model because it is outside the active model selection.";

export function subagentModelSelectionHook(host: FacetHost<PiRoamPrincipal>) {
	const pending = new Map<string, { session: SessionId; read(): Promise<SubagentSelectionEvidence> }>();
	const allowed = allow({});
	const denied = deny("PowerToys subagent evidence is available only to the server");
	host.serve(
		SubagentSelectionEvidence,
		({ session }) => ({
			async read({ ticket }) {
				const gate = pending.get(ticket);
				if (gate?.session !== session) return UnverifiedSelection;
				pending.delete(ticket);
				return gate.read();
			},
		}),
		{
			admit: (_params, principal) => constant(principal.kind === "server" ? allowed : denied),
		},
	);
	async function decide(
		session: SessionId,
		open: () => OpenHarness | undefined,
		api: Pick<HookApi, "conversationId" | "taskId">,
		action: ModelSelectionAction | { kind: "target"; name: string },
		settings: () => SessionSettings | null | undefined,
		context: Context,
	): Promise<ModelSelectionDecision> {
		const durable = open()?.durable;
		if (durable === undefined) return UnverifiedSelection;
		const ticket = uuidv7();
		const deadline = AbortSignal.timeout(8_000);
		const bound = withAbortSignal(
			context.abortSignal === undefined ? deadline : AbortSignal.any([deadline, context.abortSignal]),
			context,
		);
		pending.set(ticket, {
			session,
			read: () =>
				durable.commit(async (tx) => {
					const people = await activeModelOrigin(tx, api);
					if (people === null) return UnverifiedSelection;
					if (people.length === 0) return { kind: "autonomous" };
					if (action.kind !== "target") return { kind: "people", people, action };
					const known = settings();
					let target: ConversationKey | undefined;
					if (known?.known === true && !known.ended) {
						// Match native name resolution: first archived match unless a live match owns the name.
						for (const [key, row] of known.conversations) {
							if (row.name === action.name && (row.archived !== true || target === undefined)) target = key;
						}
					}
					const id = target === undefined ? undefined : conversationId(target);
					const applied =
						id !== undefined && (await tx.conversation(id)) !== undefined
							? (await tx.doc(AgentDoc, id)).model
							: undefined;
					const desired =
						target === undefined || known?.known !== true ? undefined : known.conversations.get(target)?.model;
					const model =
						desired?.provider === applied?.provider && desired?.model === applied?.modelId ? desired : undefined;
					return {
						kind: "people",
						people,
						action: {
							kind: "deliver",
							name: action.name,
							...(target === undefined ? {} : { target }),
							...(model == null ? {} : { model }),
						},
					};
				}, bound),
		});
		try {
			return await chord(
				async (ctx) => (await ctx.get(CheckSubagentSelection, { session })).check({ ticket }, ctx),
				bound,
			);
		} finally {
			pending.delete(ticket);
		}
	}
	return (
		session: SessionId,
		open: () => OpenHarness | undefined,
		settings: () => SessionSettings | null | undefined,
	) => {
		const catalogWrap: Wrap = {
			kind: "tool",
			tool: MODEL_LIST,
			wrap: (tool) => ({
				...tool,
				async execute(args, api, context) {
					try {
						const result = await tool.execute(args, api, context);
						if (result.kind !== undefined) return result;
						return (
							(await filterAgentModelList(result, (rows) =>
								decide(session, open, api, { kind: "list", rows }, settings, context),
							)) ?? result
						);
					} catch {
						context.abortSignal?.throwIfAborted();
						return CATALOG_ERROR;
					}
				},
			}),
		};
		const admissionHook = hook(ToolTask, {
			async beforeTool(call, api, context) {
				const configure = call.name === CONFIGURE;
				const send = call.name === SEND;
				if (call.name !== SPAWN && call.name !== UPDATE && !configure && !send) return;
				const chosen = call.arguments.model;
				const to = call.arguments.to;
				if ((call.name === UPDATE || configure) && chosen === undefined) return;
				if (send && (typeof to !== "string" || to === "main")) return;
				const unknown = configure ? CHILD_MODEL : UNVERIFIED;
				try {
					if (send || configure) {
						const conversation = await open()?.durable.commit(
							(tx) => tx.conversation(api.conversationId),
							context,
						);
						if (conversation === undefined) return { block: unknown };
						// Top-level settings and sibling-send admission remain native.
						if (configure ? conversation.owner === undefined : conversation.owner !== undefined) return;
					}
					if (chosen != null && checkValue(ModelChoice, chosen) !== undefined) return { block: unknown };
					const model = chosen == null ? undefined : (chosen as ModelChoice);
					const action =
						send && typeof to === "string"
							? { kind: "target" as const, name: to }
							: { kind: "choose" as const, ...(model === undefined ? {} : { model }) };
					const result = await decide(session, open, api, action, settings, context);
					switch (result.kind) {
						case "unfiltered":
							return;
						case "checked":
							// Pass the exact default checked by the server, not a later default that has not been checked.
							if (send || model !== undefined) return;
							// Native configure ignores an accompanying thinking level on a null reset.
							if (configure) {
								const { thinking: _ignored, ...rest } = call.arguments;
								return { arguments: { ...rest, model: result.model } };
							}
							return { arguments: { ...call.arguments, model: result.model } };
						case "excluded":
							return { block: EXCLUDED };
						case "no-default":
							return {
								block: "PowerToys could not check an inherited model: choose an explicit offered model.",
							};
						case "unoffered":
							return { block: "That model is not offered in this session." };
						default:
							return { block: unknown };
					}
				} catch {
					context.abortSignal?.throwIfAborted();
					return { block: unknown };
				}
			},
			// Validate the composed result, including wrappers outside ours, before it reaches the transcript.
			afterTool(call, result) {
				if (call.name !== MODEL_LIST) return;
				if (result.isError === true) {
					if (result.structuredOutput !== undefined) return CATALOG_ERROR;
				} else if (checkValue(OfferedModelRows, result.structuredOutput) !== undefined) return LIST_ERROR;
			},
		});
		return { catalogWrap, admissionHook };
	};
}

/** Filter inside execute, before Durable can keep either native result channel. */
export async function filterAgentModelList(
	result: ToolExecutionResult,
	filter: (rows: ProviderRows[]) => Promise<ModelSelectionDecision>,
): Promise<ToolExecutionResult | undefined> {
	try {
		if (result.isError === true) return CATALOG_ERROR;
		if (checkValue(OfferedModelRows, result.structuredOutput) !== undefined) return LIST_ERROR;
		const decision = await filter(result.structuredOutput as ProviderRows[]);
		if (decision.kind === "unfiltered") return;
		if (decision.kind !== "listed") return LIST_ERROR;
		return {
			structuredOutput: decision.rows,
			output: [{ type: "text", text: JSON.stringify(decision.rows) }],
		};
	} catch {
		// Do not return or include the native output when attribution, validation or filtering failed.
		return LIST_ERROR;
	}
}
