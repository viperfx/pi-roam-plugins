import type { BrowserRecognizer } from "../voice/browser-recognition.ts";

/** A browser-shaped fake; no permission prompts, audio or network. */
export function speechFixture(which: "standard" | "prefixed" | "unsupported" | "insecure" = "standard") {
	const engines: Speech[] = [];
	class Speech implements BrowserRecognizer {
		lang = "";
		continuous = false;
		interimResults = true;
		onstart: BrowserRecognizer["onstart"] = null;
		onspeechstart: BrowserRecognizer["onspeechstart"] = null;
		onspeechend: BrowserRecognizer["onspeechend"] = null;
		onaudioend: BrowserRecognizer["onaudioend"] = null;
		onresult: BrowserRecognizer["onresult"] = null;
		onerror: BrowserRecognizer["onerror"] = null;
		onend: BrowserRecognizer["onend"] = null;
		/** Callbacks kept to simulate already-queued events after the engine has been abandoned. */
		queuedResult: BrowserRecognizer["onresult"] = null;
		aborts = 0;
		stops = 0;
		onStop?: () => void;
		activated = false;
		results: { isFinal: boolean; 0: { transcript: string } }[] = [];
		constructor() {
			engines.push(this);
		}
		start() {
			this.activated = navigator.userActivation.isActive;
			this.queuedResult = this.onresult;
		}
		stop() {
			this.stops++;
			this.onStop?.();
		}
		abort() {
			this.aborts++;
			this.emit("abort callback", true, this.results.length);
		}
		emit(text: string, isFinal = true, resultIndex = this.results.length) {
			this.results[resultIndex] = { isFinal, 0: { transcript: text } };
			this.queuedResult?.({ resultIndex, results: this.results });
		}
	}
	Object.defineProperties(globalThis, {
		SpeechRecognition: {
			configurable: true,
			value: which === "standard" || which === "insecure" ? Speech : undefined,
		},
		webkitSpeechRecognition: { configurable: true, value: which === "prefixed" ? Speech : undefined },
	});
	if (which === "insecure") Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: false });
	return engines;
}
