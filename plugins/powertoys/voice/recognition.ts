export type Phase = "starting" | "listening" | "processing";
export type Problem = "permission" | "microphone" | "service" | "language" | "silence" | "timeout" | "failed";

export type RecognitionEvent =
	| { readonly kind: Phase }
	| { readonly kind: "final"; readonly id: number; readonly text: string }
	| { readonly kind: "failure"; readonly problem: Problem }
	| { readonly kind: "ended" };

export type CancelReason =
	| "user"
	| "hidden"
	| "unmounted"
	| "inactive"
	| "superseded"
	| "draft-changed"
	| "timeout"
	| "failure"
	| "ended";

export type RecognitionRequest = {
	readonly locale: string;
	/** Abort ends capture, detaches callbacks and discards buffered results. `reason` is a CancelReason. */
	readonly signal: AbortSignal;
	/** Report in order. Final IDs are unique within a run; repeated delivery of an ID is ignored. */
	readonly report: (event: RecognitionEvent) => void;
};

export type RecognitionCapture = {
	/** Stop acquiring audio now, then report pending finals and end. Abort still discards them. */
	readonly finish: () => void;
};

/** A fresh run per activation. Start capture inside this call when user activation is needed. */
export type RecognitionBackend = {
	/** Return a handle only for engines that safely separate stopping capture from cancelling the run. */
	readonly start: (request: RecognitionRequest) => RecognitionCapture | undefined;
};
