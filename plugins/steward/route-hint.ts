import type { ConversationView, LiveState } from "@earendil-works/pi-roam/v1/web";
import { storedStewardBackend } from "./attribution.ts";

// Read the actual committed message rather than the Steward's global last decision.
export function lastRoutedBackend(view: ConversationView | null | undefined, conversation: string): string | undefined {
	if (!view || String(view.conversation.id) !== conversation) return;
	const live = view.docs["pi.live"] as LiveState | undefined;
	if (live?.generation || live?.runFailure) return;
	for (let i = view.entries.length - 1; i >= 0; i--) {
		const entry = view.entries[i]!;
		if (entry.conversationId !== view.conversation.id) continue;
		if (entry.kind === "pi.reset") return;
		for (const message of entry.model ?? []) {
			if (message.role === "user") return;
			if (message.role === "assistant")
				return message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse"
					? storedStewardBackend(message)
					: undefined;
		}
	}
}
