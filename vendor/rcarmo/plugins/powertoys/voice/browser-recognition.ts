// Web Speech API approach adapted from Pepijn Senders' voice plugin (see LICENSE.upstream).
import type { Problem, RecognitionBackend } from "./recognition.ts";

type SpeechResult = {
	readonly isFinal: boolean;
	readonly [index: number]: { readonly transcript: string } | undefined;
};
type SpeechResults = {
	readonly resultIndex: number;
	readonly results: ArrayLike<SpeechResult>;
};

export type BrowserRecognizer = {
	lang: string;
	continuous: boolean;
	interimResults: boolean;
	onstart: (() => void) | null;
	onspeechstart: (() => void) | null;
	onspeechend: (() => void) | null;
	onaudioend: (() => void) | null;
	onresult: ((event: SpeechResults) => void) | null;
	onerror: ((event: { readonly error: string }) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop?(): void;
	abort(): void;
};

type RecognizerClass = new () => BrowserRecognizer;
export type BrowserRecognition =
	| { readonly kind: "available"; readonly backend: RecognitionBackend }
	| { readonly kind: "unsupported" | "insecure" };

/** Only tests for the API. Does not read permissions or construct or start a recognizer. */
export function browserRecognition(): BrowserRecognition {
	if (!globalThis.isSecureContext) return { kind: "insecure" };
	const features = globalThis as typeof globalThis & {
		readonly SpeechRecognition?: RecognizerClass;
		readonly webkitSpeechRecognition?: RecognizerClass;
	};
	const Recognizer = features.SpeechRecognition ?? features.webkitSpeechRecognition;
	return Recognizer === undefined
		? { kind: "unsupported" }
		: { kind: "available", backend: createBrowserBackend(Recognizer) };
}

export function createBrowserBackend(Recognizer: RecognizerClass): RecognitionBackend {
	return {
		start({ locale, signal, report }) {
			if (signal.aborted) return;
			const speech = new Recognizer();
			let closed = false;
			let audioEnded = false;
			const close = () => {
				if (closed) return;
				closed = true;
				signal.removeEventListener("abort", cancel);
				speech.onstart = speech.onspeechstart = speech.onspeechend = speech.onaudioend = speech.onend = null;
				speech.onresult = speech.onerror = null;
			};
			const cancel = () => {
				close();
				// The browser may already have released its engine. Deliver no events even if it dispatches on abort.
				try {
					speech.abort();
				} catch {
					// Already ended.
				}
			};
			signal.addEventListener("abort", cancel, { once: true });
			speech.lang = locale;
			speech.continuous = true;
			speech.interimResults = false;
			const listening = () => {
				if (!closed) report({ kind: "listening" });
			};
			const processing = () => {
				if (!closed) report({ kind: "processing" });
			};
			speech.onstart = speech.onspeechstart = listening;
			speech.onspeechend = processing;
			speech.onaudioend = () => {
				audioEnded = true;
				processing();
			};
			speech.onresult = ({ resultIndex, results }) => {
				let finishedPhrase = false;
				for (let index = resultIndex; !closed && index < results.length; index++) {
					const result = results[index];
					const text = result?.[0]?.transcript;
					if (result?.isFinal && text) {
						finishedPhrase = true;
						report({ kind: "final", id: index, text });
					}
				}
				if (finishedPhrase && !audioEnded) listening();
			};
			speech.onerror = ({ error }) => {
				if (!closed) report({ kind: "failure", problem: problemOf(error) });
			};
			speech.onend = () => {
				if (closed) return;
				close();
				report({ kind: "ended" });
			};
			speech.start();
			const stop = typeof speech.stop === "function" ? speech.stop.bind(speech) : undefined;
			if (!stop) return;
			return {
				finish: () => {
					// The browser may already have stopped acquiring audio and still owe its final result.
					if (!closed && !audioEnded) stop();
				},
			};
		},
	};
}

function problemOf(error: string): Problem {
	switch (error) {
		case "not-allowed":
		case "service-not-allowed":
			return "permission";
		case "audio-capture":
			return "microphone";
		case "network":
			return "service";
		case "language-not-supported":
			return "language";
		case "no-speech":
			return "silence";
		default:
			return "failed";
	}
}
