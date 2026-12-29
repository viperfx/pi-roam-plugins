// Temporary compatibility workaround for earendil-works/elanor#248.
// ComposerParts can insert known text, but cannot intercept Prompt's native beforeinput
// handler or retrieve the text of this WebKit edit. Use only Pi's documented layout hooks.

export function isIPadWebKit({
	userAgent,
	platform,
	maxTouchPoints,
}: Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">): boolean {
	return (
		/\bAppleWebKit\//.test(userAgent) &&
		(/\biPad\b/.test(userAgent) || (platform === "MacIntel" && maxTouchPoints > 1))
	);
}

const promptSelector =
	'[role="textbox"][aria-multiline="true"][contenteditable="true"]:not([aria-disabled="true"], [aria-readonly="true"])';

function writablePrompt(target: EventTarget | null): HTMLElement | null {
	if (
		!(target instanceof HTMLElement) ||
		target.ownerDocument.activeElement !== target ||
		!target.matches(promptSelector) ||
		target.parentElement?.closest("[contenteditable]")
	)
		return null;
	const field = target.closest("[data-composer-field]");
	const panel = target.closest("[data-composer]");
	if (!field || !panel || field.closest("[data-composer]") !== panel) return null;
	const prompts = field.querySelectorAll(promptSelector);
	return prompts.length === 1 && prompts[0] === target ? target : null;
}

type Span = Pick<AbstractRange, "startContainer" | "startOffset" | "endContainer" | "endOffset">;

function sameRange(a: Span, b: Span): boolean {
	return (
		a.startContainer === b.startContainer &&
		a.startOffset === b.startOffset &&
		a.endContainer === b.endContainer &&
		a.endOffset === b.endOffset
	);
}

function selectionIn(prompt: HTMLElement): Range | null {
	const selection = prompt.ownerDocument.getSelection();
	if (selection?.rangeCount !== 1) return null;
	const range = selection.getRangeAt(0);
	return prompt.contains(range.startContainer) && prompt.contains(range.endContainer) ? range : null;
}

function plainPrompt(prompt: HTMLElement, range: Span): boolean {
	// Never let an opaque browser edit touch chips or markup. A trailing BR may just
	// be the editor's last-line placeholder; do not allow either endpoint inside it.
	const inText = (node: Node) => node === prompt || (node instanceof Text && node.parentNode === prompt);
	if (!inText(range.startContainer) || !inText(range.endContainer)) return false;
	for (const node of prompt.childNodes) {
		if (!(node instanceof Text) && !(node === prompt.lastChild && node instanceof HTMLBRElement)) return false;
	}
	return true;
}

type TextInputSignal = Pick<Event, "isTrusted" | "target" | "defaultPrevented">;
type InputSignal = TextInputSignal &
	Pick<InputEvent, "bubbles" | "cancelable" | "composed" | "data" | "dataTransfer" | "inputType" | "isComposing">;
type BeforeInputSignal = InputSignal & Pick<InputEvent, "getTargetRanges">;
type FollowedInputType = "" | "insertText";
type CapturedInput = { phase: "input"; prompt: HTMLElement; range: Span; token: object };
type EditSignal =
	| { phase: "textInput"; prompt: HTMLElement }
	| { phase: "beforeinput"; prompt: HTMLElement; inputType: FollowedInputType }
	| CapturedInput;

function copyRange({ startContainer, startOffset, endContainer, endOffset }: Span): Span {
	return { startContainer, startOffset, endContainer, endOffset };
}

function plainCaret(prompt: HTMLElement): Range | null {
	const live = selectionIn(prompt);
	return live?.collapsed && plainPrompt(prompt, live) ? live : null;
}

// The gate takes event shape, not an artificial trust override in the installed listener.
// WebKit's DictationCommand follows a legacy textInput event. Other WebKit editing
// commands can have this empty inputType too, so require both events in the same edit.
export function scribbleGate(doc: Document) {
	let composing = new WeakSet<EventTarget>();
	let pending: EditSignal | undefined;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	const capturedInput = new WeakMap<InputSignal, object>();
	let settled: { prompt: HTMLElement; range: Span } | undefined;
	let notify: ReturnType<typeof setTimeout> | undefined;

	function takeSignal() {
		clearTimeout(expiry);
		expiry = undefined;
		const signal = pending;
		pending = undefined;
		return signal;
	}

	function arm(signal: EditSignal) {
		pending = signal;
		expiry = setTimeout(takeSignal, 0);
	}

	function cancelNotify() {
		clearTimeout(notify);
		notify = undefined;
	}

	function clearSelection() {
		cancelNotify();
		settled = undefined;
	}

	function compositionStarted({ target }: Pick<Event, "target">) {
		const prompt = writablePrompt(target);
		if (prompt) composing.add(prompt);
		if (pending?.prompt === target) takeSignal();
	}

	return {
		selectionChanged({ isTrusted }: Pick<Event, "isTrusted">) {
			if (!isTrusted) return;
			const prompt = writablePrompt(doc.activeElement);
			const live = prompt && selectionIn(prompt);
			// WebKit can deliver a delayed notification for the caret already read on input.
			if (live && settled?.prompt === prompt && sameRange(live, settled.range)) return;
			clearSelection();
			if (!prompt || !live) return;
			const range = copyRange(live);
			// Let Elanor read a new selection before bypassing its beforeinput handler.
			notify = setTimeout(() => {
				notify = undefined;
				const current = writablePrompt(doc.activeElement) === prompt && selectionIn(prompt);
				if (current && sameRange(current, range)) settled = { prompt, range };
			}, 0);
		},
		textInput(event: TextInputSignal) {
			takeSignal();
			if (!event.isTrusted || event.defaultPrevented) return;
			const prompt = writablePrompt(event.target);
			if (!prompt || composing.has(prompt)) return;
			arm({ phase: "textInput", prompt });
		},
		beforeInput(event: BeforeInputSignal): boolean {
			const claimed = takeSignal();
			const { inputType } = event;
			const opaque = inputType === "";
			if (
				(!opaque && inputType !== "insertText") ||
				!event.isTrusted ||
				!event.bubbles ||
				!event.cancelable ||
				!event.composed ||
				event.defaultPrevented ||
				event.isComposing
			)
				return false;
			if (!settled) return false;
			const { prompt, range } = settled;
			if (
				event.target !== prompt ||
				composing.has(prompt) ||
				(opaque && (claimed?.phase !== "textInput" || claimed.prompt !== prompt)) ||
				writablePrompt(event.target) !== prompt
			)
				return false;
			const live = selectionIn(prompt);
			if (
				!live ||
				(!opaque && !live.collapsed) ||
				!sameRange(live, range) ||
				!plainPrompt(prompt, live) ||
				(event.data === null) !== opaque ||
				event.dataTransfer !== null
			)
				return false;
			const ranges = event.getTargetRanges();
			const [target] = ranges;
			if (ranges.length !== 1 || !target || !sameRange(live, target)) return false;
			// Plain insertText (including a recognised word with no alternatives) is not
			// intercepted. Its native input can also advance an already-settled caret.
			arm({ phase: "beforeinput", prompt, inputType });
			return opaque;
		},
		compositionStarted,
		compositionEnded({ target }: Pick<Event, "target">) {
			if (target) composing.delete(target);
			if (pending?.prompt === target) takeSignal();
		},
		input(event: InputSignal | Pick<Event, "target">) {
			const expected = takeSignal();
			if (!("isComposing" in event)) return;
			if (event.isComposing) {
				compositionStarted(event);
				return;
			}
			if (
				expected?.phase !== "beforeinput" ||
				event.target !== expected.prompt ||
				event.inputType !== expected.inputType ||
				!event.isTrusted ||
				!event.bubbles ||
				!event.composed ||
				event.cancelable ||
				event.defaultPrevented ||
				composing.has(expected.prompt) ||
				writablePrompt(event.target) !== expected.prompt
			)
				return;
			const live = plainCaret(expected.prompt);
			if (!live || (event.data === null) !== (expected.inputType === "") || event.dataTransfer !== null) return;
			const token = {};
			capturedInput.set(event, token);
			arm({ phase: "input", prompt: expected.prompt, range: copyRange(live), token });
		},
		inputReadBack(event: InputSignal) {
			const token = capturedInput.get(event);
			capturedInput.delete(event);
			const observed = pending;
			if (observed?.phase !== "input" || observed.token !== token) return;
			takeSignal();
			if (writablePrompt(event.target) !== observed.prompt) return;
			const live = plainCaret(observed.prompt);
			if (!live || !sameRange(live, observed.range)) return;
			// Native input reaches Elanor before WebKit delivers selectionchange. If
			// readback kept that caret, it is safe to use now, not a task later.
			cancelNotify();
			settled = { prompt: observed.prompt, range: observed.range };
		},
		blurred({ target }: Pick<Event, "target">) {
			if (target) composing.delete(target);
			if (pending?.prompt === target) takeSignal();
			if (settled?.prompt === target || notify !== undefined) clearSelection();
		},
		reset() {
			composing = new WeakSet();
			takeSignal();
			clearSelection();
		},
	};
}

function observeScribble(doc: Document): () => void {
	const controller = new AbortController();
	const { signal } = controller;
	const capture = { capture: true, signal };
	const gate = scribbleGate(doc);
	doc.addEventListener("selectionchange", gate.selectionChanged, { signal });
	// Observe in bubble so cancellation by the prompt is already visible.
	doc.defaultView?.addEventListener("textInput", gate.textInput, { signal });
	doc.addEventListener(
		"beforeinput",
		(event) => {
			// Only skip the target's cancellation. The native edit's default and subsequent
			// input must still run so Elanor reads the value, caret and undo through its normal path.
			if (event instanceof InputEvent && gate.beforeInput(event)) event.stopPropagation();
		},
		capture,
	);
	doc.addEventListener("input", gate.input, capture);
	doc.defaultView?.addEventListener(
		"input",
		(event) => {
			if (event instanceof InputEvent) gate.inputReadBack(event);
		},
		{ signal },
	);
	doc.addEventListener("compositionstart", gate.compositionStarted, capture);
	doc.addEventListener("compositionend", gate.compositionEnded, capture);
	doc.addEventListener("blur", gate.blurred, capture);
	doc.defaultView?.addEventListener("pagehide", gate.reset, { signal });
	return () => {
		controller.abort();
		gate.reset();
	};
}

// A page hold can appear in more than one view on the same document. Share the capture gate.
const captures = new WeakMap<Document, { leases: number; stop: () => void }>();

export function mountScribbleWorkaround(doc: Document): () => void {
	const capture = captures.get(doc) ?? { leases: 0, stop: observeScribble(doc) };
	if (capture.leases++ === 0) captures.set(doc, capture);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		if (--capture.leases === 0) {
			captures.delete(doc);
			capture.stop();
		}
	};
}
