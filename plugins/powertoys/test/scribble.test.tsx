// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { MeModalRoute } from "@earendil-works/pi-roam/v1/web/chrome";
import { openModalRoute, PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { Composer } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { fixturePage } from "../../../shared/test/component.ts";
import { changeScheme } from "../../../shared/test/scheme.node.ts";
import { IPadScribblePreference, VoiceDictationPreference } from "../contract.ts";
import { isIPadWebKit, mountScribbleWorkaround, scribbleGate } from "../scribble.ts";
import powertoysWeb from "../web.tsx";
import { allowlistPageServices } from "./allowlist-page-services.ts";

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const emptyInput = { bubbles: true, cancelable: true, composed: true };
const signalFor = (target: EventTarget) => ({ target, isTrusted: true, defaultPrevented: false });

// Stand-in WebKit event metadata. Never override isTrusted on a dispatched browser event.
function shape(prompt: HTMLElement) {
	return {
		...signalFor(prompt),
		...emptyInput,
		inputType: "",
		data: null,
		dataTransfer: null,
		isComposing: false,
		getTargetRanges: () => [new StaticRange(document.getSelection()!.getRangeAt(0))],
	};
}

function barePrompt() {
	const panel = document.body.appendChild(document.createElement("div"));
	panel.dataset.composer = "";
	panel.innerHTML = `<div data-composer-field><div role="textbox" aria-multiline="true" contenteditable="true"></div></div>`;
	const prompt = panel.querySelector<HTMLElement>('[role="textbox"]')!;
	prompt.focus();
	return prompt;
}

it("selects iPad WebKit in mobile and desktop-class mode, not phones, desktops or Android", () => {
	const fixtures = [
		["Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1", "iPad", 5, true],
		[
			"Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/140 Mobile/15E148 Safari/604.1",
			"iPad",
			5,
			true,
		],
		["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Safari/605.1.15", "MacIntel", 5, true],
		["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Safari/605.1.15", "MacIntel", 0, false],
		["Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148", "iPhone", 5, false],
		["Mozilla/5.0 (Android) AppleWebKit/537.36 Chrome/140", "Linux armv8l", 5, false],
		["iPad", "iPad", 5, false],
	] as const;
	for (const [userAgent, platform, maxTouchPoints, expected] of fixtures)
		assert.equal(isIPadWebKit({ userAgent, platform, maxTouchPoints }), expected, userAgent);
});

it("admits a settled plain caret or text selection but never an edit at an unsettled caret", async (test) => {
	const prompt = barePrompt();
	const selection = document.getSelection()!;
	const gate = scribbleGate(document);
	test.after(() => gate.reset());
	const attempt = () => {
		gate.textInput(signalFor(prompt));
		return gate.beforeInput(shape(prompt));
	};
	selection.collapse(prompt, 0);
	assert.equal(attempt(), false, "focus without a delivered selectionchange is not enough");
	gate.selectionChanged({ isTrusted: false });
	await nextTask();
	assert.equal(attempt(), false, "synthetic selectionchange does not settle the caret");
	gate.selectionChanged({ isTrusted: true });
	assert.equal(attempt(), false, "selectionchange listeners have not all finished");
	await nextTask();
	assert.equal(attempt(), true, "a settled empty draft accepts the native path");
	assert.equal(gate.beforeInput(shape(prompt)), false, "one textInput authorizes at most one beforeinput");

	const words = prompt.appendChild(document.createTextNode("before selected after\n"));
	prompt.append(document.createElement("br"));
	selection.setBaseAndExtent(words, 15, words, 7);
	assert.equal(attempt(), false, "a same-task caret move must leave Elanor's selection snapshot intact");
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	assert.equal(attempt(), true, "a backwards plain text selection compares in normalized DOM order");
	selection.collapse(words, 3);
	gate.selectionChanged({ isTrusted: true });
	gate.reset();
	await nextTask();
	assert.equal(attempt(), false, "teardown must cancel the pending selection snapshot");
});

it("does not bypass normal edits, other editors, composition, or any draft with chips or rich nodes", async (test) => {
	const prompt = barePrompt();
	const words = prompt.appendChild(document.createTextNode("plain"));
	const selection = document.getSelection()!;
	selection.collapse(words, 2);
	const gate = scribbleGate(document);
	test.after(() => gate.reset());
	const candidacy = shape(prompt);
	gate.selectionChanged(candidacy);
	await nextTask();
	gate.textInput({ ...candidacy, isTrusted: false });
	assert.equal(gate.beforeInput(candidacy), false);
	gate.textInput({ ...candidacy, defaultPrevented: true });
	assert.equal(gate.beforeInput(candidacy), false);
	gate.textInput(candidacy);
	await nextTask();
	assert.equal(gate.beforeInput(candidacy), false, "a stale textInput cannot admit a later unknown edit");

	for (const patch of [
		{ isTrusted: false },
		{ bubbles: false },
		{ composed: false },
		{ cancelable: false },
		{ defaultPrevented: true },
		{ isComposing: true },
		{ data: "" },
		{ dataTransfer: new DataTransfer() },
		{ inputType: "insertText" },
		{ inputType: "insertCompositionText" },
		{ inputType: "insertReplacementText" },
		{ inputType: "insertFromPaste" },
		{ inputType: "deleteContentBackward" },
		{ inputType: "historyUndo" },
		{ inputType: "historyRedo" },
		{ inputType: "formatBold" },
		{ inputType: "unknown" },
		{ getTargetRanges: () => [] },
		{ getTargetRanges: () => [...candidacy.getTargetRanges(), ...candidacy.getTargetRanges()] },
		{
			getTargetRanges: () => [
				new StaticRange({ startContainer: words, startOffset: 1, endContainer: words, endOffset: 3 }),
			],
		},
	]) {
		gate.textInput(candidacy);
		assert.equal(gate.beforeInput({ ...candidacy, ...patch }), false, Object.keys(patch).join(","));
		assert.equal(gate.beforeInput(candidacy), false, "an intervening beforeinput consumes the signal");
	}

	const composition = new CompositionEvent("compositionstart");
	prompt.addEventListener("compositionstart", gate.compositionStarted, { once: true });
	prompt.dispatchEvent(composition);
	gate.textInput(candidacy);
	assert.equal(gate.beforeInput(candidacy), false, "pending IME is excluded even if beforeinput.isComposing is false");
	const other = document.body.appendChild(document.createElement("textarea"));
	gate.compositionEnded({ target: other });
	gate.blurred({ target: other });
	gate.textInput(candidacy);
	assert.equal(
		gate.beforeInput(candidacy),
		false,
		"another editor ending composition or blurring cannot clear this IME",
	);
	prompt.addEventListener("compositionend", gate.compositionEnded, { once: true });
	prompt.dispatchEvent(new CompositionEvent("compositionend"));
	gate.input({ ...shape(prompt), isComposing: true });
	gate.textInput(candidacy);
	assert.equal(gate.beforeInput(candidacy), false, "a composing input can arrive without compositionstart");
	gate.compositionEnded({ target: prompt });
	gate.textInput(candidacy);
	assert.equal(gate.beforeInput(candidacy), true, "compositionend restores eligibility for a new edit");
	const controlTextbox = prompt.parentElement!.appendChild(prompt.cloneNode(true)) as HTMLElement;
	gate.textInput(candidacy);
	assert.equal(gate.beforeInput(candidacy), false, "a field with another editable textbox is ambiguous");
	controlTextbox.remove();
	for (const attr of ["aria-readonly", "aria-disabled"]) {
		gate.textInput(candidacy);
		prompt.setAttribute(attr, "true");
		assert.equal(gate.beforeInput(candidacy), false);
		prompt.removeAttribute(attr);
	}
	const chip = prompt.appendChild(document.createElement("span"));
	chip.contentEditable = "false";
	chip.textContent = "@file";
	gate.textInput(candidacy);
	assert.equal(gate.beforeInput(candidacy), false, "a chip outside the target range is still protected");
	selection.setBaseAndExtent(prompt, 2, words, 1);
	gate.selectionChanged(candidacy);
	await nextTask();
	gate.textInput(candidacy);
	assert.equal(gate.beforeInput(candidacy), false, "a backwards selection cannot replace a chip");
	chip.contentEditable = "inherit";
	gate.textInput(candidacy);
	assert.equal(gate.beforeInput(candidacy), false, "inline markup cannot admit a default-typed edit");
	chip.remove();
	const nested = prompt.appendChild(prompt.cloneNode(false)) as HTMLElement;
	nested.tabIndex = 0;
	nested.focus();
	selection.collapse(nested, 0);
	gate.selectionChanged(candidacy);
	await nextTask();
	gate.textInput(signalFor(nested));
	assert.equal(gate.beforeInput(shape(nested)), false, "an editor nested in the prompt cannot claim the event");
	const unrelated = document.body.appendChild(prompt.cloneNode(true)) as HTMLElement;
	unrelated.focus();
	gate.selectionChanged(candidacy);
	await nextTask();
	gate.textInput(signalFor(unrelated));
	assert.equal(gate.beforeInput(shape(unrelated)), false);
});

it("promotes a caret only after the same eligible input reaches readback unchanged", async (test) => {
	const prompt = barePrompt();
	const other = document.body.appendChild(document.createElement("textarea"));
	const text = prompt.appendChild(document.createTextNode("sample"));
	const selection = document.getSelection()!;
	const gate = scribbleGate(document);
	test.after(() => gate.reset());
	const input = () => ({ ...shape(prompt), cancelable: false });
	const attempt = () => {
		gate.textInput(signalFor(prompt));
		return gate.beforeInput(shape(prompt));
	};
	const captureAs = (patch: Partial<InputEvent>) => (native: ReturnType<typeof input>) => {
		Object.assign(native, patch);
		gate.input(native);
	};
	const forbidPayload = <T,>(event: T) =>
		Object.defineProperties(event, {
			data: { get: () => assert.fail("ineligible event data must not be read") },
			dataTransfer: { get: () => assert.fail("ineligible event dataTransfer must not be read") },
		});
	selection.collapse(text, 2);
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	assert.equal(gate.beforeInput(forbidPayload({ ...shape(prompt), inputType: "insertText", target: other })), false);
	assert.equal(
		gate.beforeInput(forbidPayload({ ...shape(prompt), inputType: "insertText", isTrusted: false })),
		false,
	);

	const scenarios = [
		[
			"untrusted input",
			(native) => {
				native.isTrusted = false;
				gate.input(forbidPayload(native));
			},
		],
		["cancelable input", captureAs({ cancelable: true })],
		["non-bubbling input", captureAs({ bubbles: false })],
		["non-composed input", captureAs({ composed: false })],
		["canceled input", captureAs({ defaultPrevented: true })],
		["different input type", captureAs({ inputType: "insertText" })],
		["different payload shape", captureAs({ data: "" })],
		["unexpected transfer", captureAs({ dataTransfer: new DataTransfer() })],
		["input during IME", captureAs({ isComposing: true })],
		[
			"input on another field",
			(native) => {
				gate.input(forbidPayload({ ...native, target: other }));
			},
		],
		["different event at readback", (native) => gate.input({ ...native })],
		[
			"expired beforeinput",
			async (native) => {
				await nextTask();
				gate.input(native);
			},
		],
		[
			"expired input",
			async (native) => {
				gate.input(native);
				await nextTask();
			},
		],
		[
			"changed caret",
			(native) => {
				gate.input(native);
				selection.collapse(text, 4);
			},
		],
		[
			"changed to a selection",
			(native) => {
				gate.input(native);
				selection.setBaseAndExtent(text, 4, text, 2);
			},
		],
		[
			"intervening input",
			(native) => {
				gate.input(native);
				gate.input({ target: prompt });
			},
		],
		[
			"intervening beforeinput",
			(native) => {
				gate.input(native);
				gate.beforeInput(shape(prompt));
			},
		],
		[
			"intervening textInput",
			(native) => {
				gate.input(native);
				gate.textInput(native);
			},
		],
		[
			"composition starts and ends",
			(native) => {
				gate.input(native);
				gate.compositionStarted(native);
				gate.compositionEnded(native);
			},
		],
		[
			"blurred and refocused",
			(native) => {
				gate.input(native);
				gate.blurred(native);
			},
		],
		[
			"reset",
			(native) => {
				gate.input(native);
				gate.reset();
			},
		],
	] satisfies [string, (native: ReturnType<typeof input>) => void | Promise<void>][];
	for (const [label, interrupt] of scenarios) {
		gate.reset();
		selection.collapse(text, 2);
		gate.selectionChanged({ isTrusted: true });
		await nextTask();
		assert.equal(attempt(), true, `eligible edit before ${label}`);
		selection.collapse(text, 3);
		const event = input();
		await interrupt(event);
		gate.inputReadBack(event);
		assert.equal(attempt(), false, `must not promote with ${label}`);
	}

	selection.collapse(text, 2);
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	assert.equal(attempt(), true);
	const outer = input();
	gate.input(outer);
	assert.equal(attempt(), true, "a new edit starts at the same settled caret");
	selection.collapse(text, 3);
	gate.input(input());
	gate.inputReadBack(outer);
	assert.equal(attempt(), false, "an older input cannot promote the pending caret of a newer event");
});

const testSession = ids.session("scribble-session");
const where = { workspace: testSession, session: testSession, conversation: "main" as ConversationKey };

it("leaves untrusted beforeinput with the real composer, whose readback keeps synthetic native-edit text and undo", async (test) => {
	const page = await fixturePage(
		{ viewport: PHONE, builtIns: ["layout", "transcript", "mentions", "preferences"] },
		BACKGROUND_CONTEXT,
	);
	const sent: unknown[] = [];
	page.render(
		<Composer
			draft="scribble-fixture"
			where={where}
			send={async (message) => {
				sent.push(message);
			}}
		/>,
	);
	const prompt = await page.screen.findByRole<HTMLElement>("textbox", { name: "Message" });
	await page.user.click(prompt);
	const gate = scribbleGate(document);
	test.after(() => gate.reset());
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	const blank = shape(prompt);
	gate.textInput(blank);
	assert.equal(gate.beforeInput(blank), true);
	const first = prompt.appendChild(document.createTextNode("first"));
	document.getSelection()?.collapse(first, 5);
	prompt.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
	assert.ok(document.activeElement === prompt);
	await page.user.keyboard("{Control>}z{/Control}");
	await waitFor(() => assert.equal(prompt.textContent, ""));
	await page.user.type(prompt, "before old after");
	const stop = mountScribbleWorkaround(document);
	test.after(stop);
	const selection = document.getSelection()!;
	const words = prompt.firstChild as Text;
	selection.setBaseAndExtent(words, 7, words, 10);
	// Compare the previous history step with Elanor's ordinary replacement path.
	const replacement = new InputEvent("beforeinput", {
		...emptyInput,
		inputType: "insertReplacementText",
		data: "ref",
	});
	assert.equal(prompt.dispatchEvent(replacement), false);
	assert.equal(prompt.textContent, "before ref after");
	await page.user.keyboard("{Control>}z{/Control}");
	await waitFor(() => assert.equal(prompt.textContent, "before old after"));
	const undoCaret = selection.anchorOffset;
	assert.equal(undoCaret, 16, "host undo restores the previous history step's caret");
	selection.setBaseAndExtent(words, 7, words, 10);
	// Let the browser notify Elanor of the selection. The gate below separately models
	// the event metadata Apple hardware would be needed to produce.
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	const info = shape(prompt);
	const beforeInput = new InputEvent("beforeinput", { ...emptyInput, targetRanges: info.getTargetRanges() });
	assert.equal(beforeInput.isTrusted, false);
	prompt.dispatchEvent(new Event("textInput", { bubbles: true, composed: true }));
	assert.equal(prompt.dispatchEvent(beforeInput), false, "untrusted input must reach the native Elanor listener");
	assert.equal(prompt.textContent, "before old after");

	gate.textInput(info);
	assert.equal(gate.beforeInput(info), true);
	// Model the editor mutation and the independent input event; Chromium cannot perform iPad Scribble.
	words.replaceData(7, 3, "ink");
	selection.collapse(words, 10);
	prompt.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
	await waitFor(() => assert.equal(prompt.textContent, "before ink after"));
	assert.ok(document.activeElement === prompt);
	assert.equal(selection.anchorOffset, 10);
	await page.user.keyboard("{Control>}z{/Control}");
	await waitFor(() => assert.equal(prompt.textContent, "before old after"));
	assert.equal(selection.isCollapsed, true);
	assert.equal(selection.anchorOffset, undoCaret);
	await page.user.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
	await waitFor(() => assert.equal(prompt.textContent, "before ink after"));
	assert.equal(selection.anchorOffset, 10);
	let nativeTyping = false;
	prompt.addEventListener(
		"beforeinput",
		(event) => {
			nativeTyping = event.isTrusted && event instanceof InputEvent && event.inputType === "insertText";
		},
		{ once: true },
	);
	await page.user.keyboard("!");
	assert.equal(nativeTyping, true);
	await waitFor(() => assert.equal(prompt.textContent, "before ink! after"));
	const format = new InputEvent("beforeinput", { ...emptyInput, inputType: "formatBold" });
	assert.equal(prompt.dispatchEvent(format), false);
	assert.equal(prompt.dispatchEvent(new InputEvent("beforeinput", { ...emptyInput, cancelable: false })), true);
	const clipboard = new DataTransfer();
	clipboard.setData("text/plain", " pasted");
	clipboard.setData("text/html", "<b> pasted</b>");
	const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard });
	assert.equal(prompt.dispatchEvent(paste), false);
	assert.equal(prompt.textContent, "before ink! pasted after");
	assert.ok(!prompt.querySelector("b"));
	assert.ok(document.activeElement === prompt);
	assert.deepEqual(sent, []);
});

it("accepts consecutive native-like words before and during selectionchange delivery in one real draft", async (test) => {
	const page = await fixturePage(
		{ viewport: PHONE, builtIns: ["layout", "transcript", "mentions", "preferences"] },
		BACKGROUND_CONTEXT,
	);
	const sent: unknown[] = [];
	page.render(
		<Composer
			draft="scribble-consecutive"
			where={where}
			send={async (message) => {
				sent.push(message);
			}}
		/>,
	);
	const prompt = await page.screen.findByRole<HTMLElement>("textbox", { name: "Message" });
	await page.user.click(prompt);
	const gate = scribbleGate(document);
	test.after(() => gate.reset());
	const selection = document.getSelection()!;
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	function recognize(word: string, label: string, inputType: "" | "insertText" = "") {
		const props = { inputType, data: inputType === "" ? null : word };
		const before = { ...shape(prompt), ...props };
		if (inputType === "") gate.textInput(signalFor(prompt));
		assert.equal(gate.beforeInput(before), inputType === "", label);
		if (inputType === "insertText") {
			const event = new InputEvent("beforeinput", {
				...emptyInput,
				...props,
				targetRanges: before.getTargetRanges(),
			});
			assert.equal(prompt.dispatchEvent(event), true, "Elanor lets ordinary native typing proceed");
		}
		// WebKit edits, moves the caret, then dispatches input before the queued selectionchange.
		const range = selection.getRangeAt(0);
		const { startContainer, startOffset, endOffset } = range;
		if (startContainer instanceof Text) {
			assert.ok(startContainer === range.endContainer);
			startContainer.replaceData(startOffset, endOffset - startOffset, word);
			selection.collapse(startContainer, startOffset + word.length);
		} else {
			const added = document.createTextNode(word);
			range.insertNode(added);
			selection.collapse(added, word.length);
		}
		const input = { ...before, ...props, cancelable: false };
		gate.input(input);
		prompt.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, ...props }));
		gate.inputReadBack(input);
	}
	recognize("first", "first word at the settled caret");
	assert.equal(prompt.textContent, "first");
	await Promise.resolve();
	recognize(" second", "second word before selectionchange for the first");
	assert.equal(prompt.textContent, "first second");
	await Promise.resolve();
	recognize(" ", "ordinary inter-word space must not be intercepted", "insertText");
	assert.equal(prompt.textContent, "first second ");
	await Promise.resolve();
	gate.selectionChanged({ isTrusted: true });
	recognize("third", "third word before the selectionchange timer can settle");
	assert.equal(prompt.textContent, "first second third");
	assert.equal(selection.anchorOffset, 18);
	assert.ok(document.activeElement === prompt);
	await page.user.keyboard("{Control>}z{/Control}");
	assert.equal(prompt.textContent, "first second ");
	assert.equal(selection.anchorOffset, 13);
	await page.user.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
	assert.equal(prompt.textContent, "first second third");
	assert.equal(selection.anchorOffset, 18);

	await page.user.click(prompt);
	const text = prompt.firstChild as Text;
	selection.setBaseAndExtent(text, 12, text, 6);
	const attempt = () => {
		gate.textInput(signalFor(prompt));
		return gate.beforeInput(shape(prompt));
	};
	assert.equal(attempt(), false, "a pointer or selection move cannot borrow the previous caret");
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	assert.equal(attempt(), true, "the user can replace a settled backwards text selection");
	// The traced WebKit path uses internal markers, not spans. A defensive replay
	// with a rich wrapper must not promote a caret captured inside that wrapper.
	const replacement = document.createElement("span");
	replacement.textContent = "middle";
	const range = selection.getRangeAt(0);
	range.deleteContents();
	range.insertNode(replacement);
	selection.collapse(replacement.firstChild, 6);
	const rich = { ...shape(prompt), cancelable: false };
	gate.input(rich);
	prompt.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
	gate.inputReadBack(rich);
	assert.equal(prompt.textContent, "first middle third");
	assert.equal(attempt(), false, "rich native readback does not establish a new settled caret");
	await waitFor(() => assert.equal(prompt.contains(replacement), false));
	gate.selectionChanged({ isTrusted: true });
	await nextTask();

	gate.compositionStarted({ target: prompt });
	prompt.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
	assert.equal(attempt(), false, "real composer composition cannot use the workaround");
	const ime = prompt.dispatchEvent(
		new InputEvent("beforeinput", {
			...emptyInput,
			inputType: "insertCompositionText",
			data: "字",
			isComposing: true,
		}),
	);
	assert.equal(ime, true, "Elanor owns the normal IME path");
	const composing = selection.getRangeAt(0);
	const inserted = document.createTextNode("字");
	composing.insertNode(inserted);
	selection.collapse(inserted, 1);
	prompt.dispatchEvent(
		new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", isComposing: true }),
	);
	prompt.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	gate.compositionEnded({ target: prompt });
	assert.equal(prompt.textContent, "first middle字 third");

	const clipboard = new DataTransfer();
	clipboard.setData("text/plain", Array(12).fill("sample").join("\n"));
	prompt.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }));
	await waitFor(() => assert.ok(prompt.querySelector('[data-chip-kind="paste"]') !== null));
	const firstText = prompt.firstChild as Text;
	selection.collapse(firstText, 2);
	gate.selectionChanged({ isTrusted: true });
	await nextTask();
	assert.equal(attempt(), false, "a real chip outside the target range still blocks the workaround");
	await page.user.keyboard("!");
	assert.equal(String(prompt.textContent).startsWith("fi!rst middle字"), true);
	assert.ok(prompt.querySelector('[data-chip-kind="paste"]') !== null);
	assert.deepEqual(sent, []);
});

function PreferencesButton() {
	const Page = useRegistry(PageRoot);
	return (
		<>
			<button type="button" onClick={() => openModalRoute(MeModalRoute, ["powertoys"])}>
				Open PowerToys preferences
			</button>
			{Page ? <Page /> : null}
		</>
	);
}

it(
	"opts in and out through the accessible preference, aborting each capture on disable",
	{ timeout: 15000 },
	async (test) => {
		const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
		const points = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
		Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
		Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
		const listeners: AbortSignal[] = [];
		const active = () => listeners.filter((signal) => !signal.aborted);
		const add = window.addEventListener;
		window.addEventListener = (...args: Parameters<Window["addEventListener"]>) => {
			const [type, , options] = args;
			if (type === "textInput" && typeof options === "object" && options?.signal) listeners.push(options.signal);
			Reflect.apply(add, window, args);
		};
		test.after(() => {
			window.addEventListener = add;
			if (platform) Object.defineProperty(navigator, "platform", platform);
			else Reflect.deleteProperty(navigator, "platform");
			if (points) Object.defineProperty(navigator, "maxTouchPoints", points);
			else Reflect.deleteProperty(navigator, "maxTouchPoints");
		});
		const page = await fixturePage(
			{
				viewport: PHONE,
				builtIns: [
					"layout",
					"transcript",
					"mentions",
					"preferences",
					"things",
					"chrome",
					"commands",
					"providers",
					"sessions",
				],
				serve: [allowlistPageServices([])],
				facets: [{ name: "rcarmo.powertoys", facet: powertoysWeb }],
			},
			BACKGROUND_CONTEXT,
		);
		page.render(<PreferencesButton />);
		await page.user.click(await page.screen.findByRole("button", { name: "Open PowerToys preferences" }));
		const checkbox = await page.screen.findByRole("checkbox", { name: "Use the iPad Scribble workaround" });
		await page.loaded();
		assert.equal(checkbox.getAttribute("aria-checked"), "false");
		assert.deepEqual(await page.readPreference(IPadScribblePreference), { version: 1, value: false });
		assert.equal(active().length, 0);
		checkbox.focus();
		await page.user.keyboard(" ");
		await waitFor(() => assert.equal(active().length, 1), { timeout: 1000 });
		const first = active()[0];
		assert.equal(checkbox.getAttribute("aria-checked"), "true");
		assert.equal(
			page.screen.queryByRole("checkbox", { name: "Enable voice dictation", checked: false }) !== null,
			true,
		);
		assert.deepEqual(await page.readPreference(VoiceDictationPreference), { version: 1, value: false });
		await changeScheme("dark");
		assert.equal(matchMedia("(prefers-color-scheme: dark)").matches, true);
		assert.ok(document.activeElement === checkbox, "live theme change preserves keyboard focus");
		assert.equal(checkbox.getAttribute("aria-checked"), "true");
		assert.ok(active()[0] === first && active().length === 1);
		await page.user.click(checkbox);
		await waitFor(() => assert.equal(active().length, 0));
		assert.equal(first?.aborted, true);
		assert.equal(checkbox.getAttribute("aria-checked"), "false");
		assert.deepEqual(await page.readPreference(IPadScribblePreference), { version: 1, value: false });
		await page.user.click(checkbox);
		await waitFor(() => assert.equal(active().length, 1));
		const second = active()[0];
		assert.notEqual(first, second);
		await page.user.click(checkbox);
		await waitFor(() => assert.equal(active().length, 0));
		assert.equal(second?.aborted, true);
		assert.equal(checkbox.getAttribute("aria-checked"), "false");
	},
);
