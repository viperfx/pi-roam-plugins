import type { Context, PiRoamPrincipal, StoreSelf } from "@earendil-works/pi-roam/v1";
import {
	AssistantEntry,
	defineExtension,
	GenerationTask,
	type Harness,
	hook,
	InboxDoc,
	type RunEnd,
	type RunEndApi,
} from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { storedStewardBackend } from "./attribution.ts";
import { RouteTag } from "./route-tag.ts";

export function routeTags(self: StoreSelf<PiRoamPrincipal>): void {
	const session = self.registry(SessionHarness);
	self.contribute(HarnessPlugins, [
		defineExtension({
			name: RouteTag.kind,
			hooks: [
				hook(GenerationTask, {
					onRunEnd(end, api, context) {
						const open = session.value;
						if (open !== undefined && !open.closing) {
							return recordRouteTag(open.durable, end, api, context);
						}
					},
				}),
			],
		}),
	]);
}

export async function recordRouteTag(
	harness: Pick<Harness, "conversation">,
	end: RunEnd,
	api: Pick<RunEndApi, "conversationId" | "entry">,
	context: Context,
): Promise<void> {
	if (end.kind !== "answered" || end.reason !== "answer" || end.cut !== undefined) return;
	const { conversationId } = api;
	const reply = await api.entry(AssistantEntry, end.answer, context);
	if (reply?.conversationId !== conversationId || reply.byTaskId !== end.taskId) return;
	const answer = reply.model?.[0];
	if (
		answer?.role !== "assistant" ||
		(answer.stopReason !== "stop" && answer.stopReason !== "length") ||
		answer.content.some((part) => part.type === "toolCall") ||
		!answer.content.some((part) => part.type === "text" && part.text.trim() !== "")
	)
		return;
	const backend = storedStewardBackend(answer);
	if (backend === undefined) return;
	const conversation = await harness.conversation(conversationId, context);
	if (conversation === undefined) return;
	await conversation.commit(async (tx) => {
		// The end commit may already have placed the next input. Link back in that case, or if a reset queues this write.
		const tail = await tx.latestEntryId(conversationId);
		const inbox = await tx.doc(InboxDoc, conversationId);
		const separated =
			tail !== end.answer || inbox.items.some((item) => item.mode === "write" && item.entry.head === "self");
		await conversation.admit(tx, {
			type: "write",
			requestId: `${RouteTag.kind}:${end.answer}`,
			entry: { kind: RouteTag.kind, data: { answer: end.answer, backend, separated } },
		});
	}, context);
}
