import { checkValue } from "@earendil-works/pi-roam/v1";
import { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	AgentDoc,
	type AssistantMessage,
	type CommitChange,
	type ConversationId,
	type TaskId,
} from "@earendil-works/pi-roam/v1/worker";
import { ContextSample, sameModel } from "./active-agent-context.ts";

type RequestedModel = { readonly provider: string; readonly id: string; readonly contextWindow: number };
const MAX_IN_FLIGHT = 128;

/** Pair terminal usage with the actual model definition the worker saw for this request. No stored history read. */
export class AgentContextRequests {
	readonly #requests = new Map<ConversationId, { readonly task: TaskId; readonly model: RequestedModel }>();
	readonly #pending = new Map<ConversationId, ContextSample>();
	readonly #choices = new Map<ConversationId, ModelChoice | null>();

	clear() {
		this.#requests.clear();
		this.#pending.clear();
		this.#choices.clear();
	}

	forget(conversation: ConversationId) {
		this.#requests.delete(conversation);
		this.#pending.delete(conversation);
	}

	request(conversation: ConversationId, task: TaskId, { provider, id, contextWindow }: RequestedModel) {
		this.forget(conversation);
		remember(this.#requests, conversation, { task, model: { provider, id, contextWindow } });
	}

	response(conversation: ConversationId, task: TaskId, response: AssistantMessage): ContextSample | undefined {
		const request = this.#requests.get(conversation);
		if (request?.task !== task) return undefined;
		this.forget(conversation);
		if (response.stopReason !== "stop" && response.stopReason !== "toolUse" && response.stopReason !== "length")
			return undefined;
		const { provider, id, contextWindow } = request.model;
		// Pi's request model names a provider thing. Provider code can stamp its own API provider name on the result.
		// The generation task pairs the result to the owning request, so retain the request's provider identity.
		if (id !== response.model) return undefined;
		const sample = {
			tokens: response.usage.totalTokens,
			capacity: contextWindow,
			at: response.timestamp,
			model: { provider, model: id, thinking: response.thinkingLevel ?? "off" },
		};
		return checkValue(ContextSample, sample) === undefined ? (sample as ContextSample) : undefined;
	}

	awaitCommit(conversation: ConversationId, sample: ContextSample) {
		remember(this.#pending, conversation, sample);
	}

	/** Publish only a matching committed assistant entry. Model and head changes clear old samples. */
	committed(changes: readonly CommitChange[]): ReadonlyMap<ConversationId, ContextSample | null> | undefined {
		let updates: Map<ConversationId, ContextSample | null> | undefined;
		const update = (id: ConversationId, sample: ContextSample | null) => {
			updates ??= new Map();
			updates.set(id, sample);
		};
		for (const change of changes) {
			if (
				change.type === "document" &&
				change.record.kind === AgentDoc.definition.kind &&
				change.conversationId !== undefined
			) {
				const id = change.conversationId;
				const stored = change.kind === "change" ? change.value : undefined;
				const ref = stored?.model;
				const choice =
					ref !== null && typeof ref === "object" && !Array.isArray(ref)
						? { provider: ref.provider, model: ref.modelId, thinking: stored?.thinkingLevel ?? "off" }
						: null;
				const next = choice && checkValue(ModelChoice, choice) === undefined ? (choice as ModelChoice) : null;
				const previous = this.#choices.get(id);
				if (previous !== undefined && sameModel(previous, next)) continue;
				remember(this.#choices, id, next);
				this.forget(id);
				update(id, null);
			} else if (change.type === "entry" && change.value.head !== undefined) {
				this.#pending.delete(change.value.conversationId);
				update(change.value.conversationId, null);
			}
		}
		if (this.#pending.size > 0) {
			for (const change of changes) {
				if (change.type !== "entry" || change.value.kind !== "pi.assistant") continue;
				const id = change.value.conversationId;
				const sample = this.#pending.get(id);
				if (!sample) continue;
				const matched = change.value.model?.some(
					(message) =>
						message.role === "assistant" &&
						(message.stopReason === "stop" ||
							message.stopReason === "toolUse" ||
							message.stopReason === "length") &&
						message.timestamp === sample.at &&
						message.model === sample.model.model &&
						message.usage.totalTokens === sample.tokens,
				);
				this.#pending.delete(id);
				if (matched) update(id, sample);
			}
		}
		return updates;
	}
}

function remember<T>(map: Map<ConversationId, T>, conversation: ConversationId, value: T) {
	map.delete(conversation);
	map.set(conversation, value);
	if (map.size > MAX_IN_FLIGHT) map.delete(map.keys().next().value!);
}
