import type { CancelReason, Phase, Problem, RecognitionBackend, RecognitionEvent } from "./recognition.ts";

export type DictationState = Phase | Problem | "ready" | "finishing" | "stopped" | "draftChanged";

// Bounds permission prompts and engines that neither report silence nor end. Never restart an engine automatically.
export const NO_PROGRESS_MS = 30_000;
type Timer = ReturnType<typeof setTimeout>;

type Run<Draft> = {
	readonly abort: AbortController;
	draft: Draft;
	inserting: boolean;
	inserted: boolean;
	phase: Phase;
	readonly seen: Set<number>;
	readonly finals: string[];
	ended: boolean;
	finishing: boolean;
	finish: (() => void) | undefined;
	flush?: Timer;
	deadline?: Timer;
};

type ComposerBinding<Draft> = {
	/** Latest native editor value, or undefined if this composer is no longer writable and shown. */
	readonly read: () => Draft | undefined;
	readonly insert: (text: string) => void;
	readonly show: (state: DictationState) => void;
	/** Stop when the composer loses visibility or starts an input method. Removed on every exit. */
	readonly watch: (signal: AbortSignal, cancel: (reason: CancelReason) => void) => void;
};

/** A controller belongs to one mounted composer in one conversation. Only one run can own the page. */
export class Dictation<Draft> {
	static #cancelActive: (() => void) | undefined;
	#run: Run<Draft> | undefined;
	readonly #supersede = () => this.cancel("superseded");

	readonly #binding: ComposerBinding<Draft>;

	constructor(binding: ComposerBinding<Draft>) {
		this.#binding = binding;
	}

	get active(): boolean {
		return this.#run !== undefined;
	}

	start(backend: RecognitionBackend, locale: string, observedDraft: Draft): void {
		if (this.#run) return;
		const draft = this.#binding.read();
		if (draft === undefined) return;
		// The imperative value includes in-progress IME text; the subscribed editor value does not.
		if (draft !== observedDraft) {
			this.#binding.show("draftChanged");
			return;
		}
		Dictation.#cancelActive?.();
		Dictation.#cancelActive = this.#supersede;
		const run: Run<Draft> = {
			abort: new AbortController(),
			draft,
			inserting: false,
			inserted: false,
			phase: "starting",
			seen: new Set(),
			finals: [],
			ended: false,
			finishing: false,
			finish: undefined,
		};
		this.#run = run;
		this.#binding.show("starting");
		try {
			this.#binding.watch(run.abort.signal, (reason) => {
				if (this.#run === run) this.cancel(reason);
			});
			if (this.#run !== run) return;
			this.#renew(run);
			const capture = backend.start({
				locale,
				signal: run.abort.signal,
				report: (event) => this.#report(run, event),
			});
			if (capture && this.#run === run) run.finish = () => capture.finish();
		} catch {
			if (this.#run === run) this.cancel("failure", "failed");
		}
	}

	stop(): void {
		const run = this.#run;
		if (!run || !this.#current(run)) return;
		if (!run.finish || run.finishing || run.phase === "starting") {
			this.cancel("user");
			return;
		}
		run.finishing = true;
		run.phase = "processing";
		if (!run.ended) this.#renew(run);
		this.#binding.show("finishing");
		try {
			if (!run.ended) run.finish();
		} catch {
			if (this.#run === run) this.cancel("failure", "failed");
		}
	}

	/** The public value subscription catches edits between engine reports, including Send clearing the draft. */
	observe(draft: Draft): void {
		const run = this.#run;
		if (run && !run.inserting && run.draft !== draft) this.cancel("draft-changed");
	}

	cancel(reason: CancelReason, state?: DictationState): void {
		const run = this.#run;
		if (!run) return;
		// Revoke ownership before notifying the adapter. An abort may synchronously call back.
		this.#run = undefined;
		if (Dictation.#cancelActive === this.#supersede) Dictation.#cancelActive = undefined;
		clearTimeout(run.flush);
		clearTimeout(run.deadline);
		run.finals.length = 0;
		run.abort.abort(reason);
		if (reason !== "unmounted")
			this.#binding.show(state ?? (reason === "draft-changed" ? "draftChanged" : "stopped"));
	}

	#renew(run: Run<Draft>): void {
		clearTimeout(run.deadline);
		run.deadline = setTimeout(() => this.cancel("timeout", "timeout"), NO_PROGRESS_MS);
	}

	#current(run: Run<Draft>): boolean {
		if (this.#run !== run) return false;
		const draft = this.#binding.read();
		if (draft === undefined) this.cancel("inactive");
		else if (draft !== run.draft && !run.inserting) this.cancel("draft-changed");
		else return true;
		return false;
	}

	#report(run: Run<Draft>, event: RecognitionEvent): void {
		if (!this.#current(run) || run.ended) return;
		switch (event.kind) {
			case "failure":
				this.cancel("failure", event.problem);
				return;
			case "starting":
			case "listening":
			case "processing":
				if (!run.finishing && run.phase !== event.kind) {
					run.phase = event.kind;
					this.#renew(run);
					this.#binding.show(event.kind);
				}
				return;
			case "final": {
				if (run.seen.has(event.id)) return;
				run.seen.add(event.id);
				const text = event.text.trim();
				if (!text) return;
				this.#renew(run);
				run.finals.push(text);
				break;
			}
			case "ended":
				run.ended = true;
				clearTimeout(run.deadline);
				break;
		}
		// Send/Queue can clear the host draft in this event turn before the controlled editor shows it.
		// Neither an engine callback nor an abort event may insert re-entrantly into that submit stack.
		run.flush ??= setTimeout(() => this.#flush(run), 0);
	}

	#flush(run: Run<Draft>): void {
		run.flush = undefined;
		for (const text of run.finals.splice(0)) {
			if (!this.#current(run)) return;
			run.inserting = true;
			try {
				this.#binding.insert(text);
				const draft = this.#binding.read();
				if (draft === undefined) {
					this.cancel("inactive");
					return;
				}
				run.draft = draft;
				run.inserted = true;
			} catch {
				if (this.#run === run) this.cancel("failure", "failed");
				return;
			} finally {
				run.inserting = false;
			}
		}
		if (run.ended && this.#current(run)) this.cancel("ended", run.inserted ? "stopped" : "silence");
	}
}
