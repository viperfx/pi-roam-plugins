import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";

const stewardMarker = "rcarmo.steward.router-attribution";

export function routeId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value.isWellFormed() &&
		!/[\p{Cc}]/u.test(value)
	);
}

export function attributedStewardAnswer(message: AssistantMessage, backend: string): AssistantMessage {
	return {
		...message,
		model: backend,
		responseModel: backend,
		diagnostics: [
			...(message.diagnostics ?? []),
			{
				type: stewardMarker,
				timestamp: message.timestamp,
				details: { requestedModel: message.model },
			},
		],
	};
}

export function storedStewardBackend(message: AssistantMessage): string | undefined {
	if (
		message.api !== "steward" ||
		!routeId(message.responseModel) ||
		message.responseModel !== message.model ||
		message.model === "auto"
	)
		return;
	return message.diagnostics?.some((note) => note.type === stewardMarker && note.details?.requestedModel === "auto")
		? message.responseModel
		: undefined;
}

// Change only the SDK input copy. The server independently checks the pinned route.
export function replayStewardHistory(context: TranscriptContext): TranscriptContext {
	let changed = false;
	const messages = context.messages.map((message) => {
		if (message.role !== "assistant" || !storedStewardBackend(message)) return message;
		changed = true;
		return { ...message, model: "auto" };
	});
	return changed ? { ...context, messages } : context;
}
