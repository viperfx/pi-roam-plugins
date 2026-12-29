// Exercise the real host composer and native Chromium events with no audio device or speech service.
// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
// roam-test: server plugins/powertoys/test/touch.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { IconButton } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, defineFacet } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import type { ComponentPageOptions } from "@earendil-works/pi-roam/v1/testing/component";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { MeModalRoute } from "@earendil-works/pi-roam/v1/web/chrome";
import { KeyRules, openModalRoute, PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { PaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { Composer, type ComposerProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { fixturePage } from "../../../shared/test/component.ts";
import { changeScheme } from "../../../shared/test/scheme.node.ts";
import { ComposerResizePreference, VoiceDictationPreference } from "../contract.ts";
import powertoysWeb from "../web.tsx";
import { allowlistPageServices } from "./allowlist-page-services.ts";
import { speechFixture } from "./speech-fixture.ts";
import { tap } from "./touch.node.ts";

const session = ids.session("voice-session");
const main = "main" as ConversationKey;
const other = "another" as ConversationKey;
const changed = "Dictation stopped because the draft changed.";
const stopped = "Dictation stopped.";
const finishing = "Finishing dictation. Press again to cancel.";
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const remap = defineFacet((_host, self) =>
	self.contribute(KeyRules, {
		admin: new Map(),
		pi: new Map(),
		person: new Map([["pi.transcript.send", { remove: ["enter"], add: ["ctrl+enter"] }]]),
	}),
);
const siblings = defineFacet((_host, self) => {
	for (const label of ["Sibling one", "Sibling two"])
		composerPart(self, {
			part: label,
			slot: "controls",
			component: () => <IconButton aria-label={label}>{label.at(-1)}</IconButton>,
		});
});

const tapControl = (element: HTMLElement) => {
	const { left, top, width, height } = element.getBoundingClientRect();
	return tap(left + width / 2, top + height / 2);
};

function OpenPreferences() {
	const Page = useRegistry(PageRoot);
	return (
		<>
			<button type="button" onClick={() => openModalRoute(MeModalRoute, ["powertoys"])}>
				Open PowerToys preferences
			</button>
			{Page === undefined ? null : <Page />}
		</>
	);
}

async function open({
	scheme = "light",
	viewport = DESKTOP,
	recognition = "standard",
	keys = false,
	overflow = false,
	language = "en",
	enabled = true,
	settings = false,
}: {
	readonly scheme?: "light" | "dark";
	readonly viewport?: ComponentPageOptions["viewport"];
	readonly recognition?: Parameters<typeof speechFixture>[0];
	readonly keys?: boolean;
	readonly overflow?: boolean;
	readonly language?: string;
	readonly enabled?: boolean;
	readonly settings?: boolean;
} = {}) {
	const engines = speechFixture(recognition);
	const page = await fixturePage(
		{
			viewport,
			colorScheme: scheme,
			language,
			...(language === "pt-PT"
				? { expectErrors: "The host transcript and non-dictation PowerToys strings fall back to English" }
				: {}),
			builtIns: [
				"layout",
				"transcript",
				"mentions",
				"preferences",
				...(settings ? ["things", "chrome", "commands", "providers", "sessions"] : []),
			],
			preferences: enabled ? [[VoiceDictationPreference, true]] : [],
			serve: [allowlistPageServices([])],
			facets: [
				...(overflow ? [{ name: "acme.controls", facet: siblings }] : []),
				...(keys ? [{ name: "test.keys", facet: remap }] : []),
				{ name: "rcarmo.powertoys", facet: powertoysWeb },
			],
		},
		BACKGROUND_CONTEXT,
	);
	const sent: Parameters<ComposerProps["send"]>[0][] = [];
	const how: Parameters<ComposerProps["send"]>[1][] = [];
	let agentStops = 0;
	const render = ({ conversation = main, shown = true, second = false, busy = false, start = false } = {}) => {
		function composer(conversation: ConversationKey, start = false) {
			return (
				<Composer
					draft={`${session}/${conversation}`}
					where={start ? { workspace: session } : { workspace: session, session, conversation }}
					slots={["controls"]}
					placeholder={conversation === main ? "Main message" : "Another message"}
					send={async (parts, mode) => {
						sent.push(parts);
						how.push(mode);
					}}
					stop={
						busy
							? async () => {
									agentStops++;
								}
							: undefined
					}
				/>
			);
		}
		page.render(
			<>
				{settings ? <OpenPreferences /> : null}
				<section aria-label="Current conversation" hidden={!shown}>
					<PaneShown value={shown}>{composer(conversation, start)}</PaneShown>
				</section>
				{second ? <section aria-label="Second composer">{composer(other)}</section> : null}
			</>,
		);
	};
	const button = (name = "Dictate") => page.screen.findByRole<HTMLButtonElement>("button", { name });
	const prompt = () => page.screen.findByRole<HTMLElement>("textbox", { name: "Message" });
	const say = (text: string) => page.screen.findByText(text, { selector: "output" });
	const latest = () => {
		const next = engines.at(-1);
		assert.ok(next, "an explicit click starts the engine synchronously");
		return next;
	};
	return { page, render, button, prompt, say, latest, engines, sent, how, agentStops: () => agentStops };
}

it("inserts only unique final words at the latest caret, with native spacing and undo", async () => {
	const ctx = await open({ recognition: "prefixed" });
	ctx.render();
	const mic = await ctx.button();
	const prompt = await ctx.prompt();
	assert.deepEqual(ctx.engines, []);
	const description = document.getElementById(mic.getAttribute("aria-describedby") ?? "");
	assert.match(description?.textContent ?? "", /browser may send microphone audio/);
	await ctx.page.user.type(prompt, "before after");
	await ctx.page.user.keyboard("{End}{Control>}{ArrowLeft}{/Control}");
	await ctx.page.user.click(mic);
	assert.ok(document.activeElement === prompt, "mouse activation leaves focus at the caret");
	const speech = ctx.latest();
	assert.equal(speech.activated, true);
	assert.equal(speech.interimResults, false);
	await ctx.say("Starting dictation. Check for a microphone permission prompt.");
	assert.ok(mic.querySelector("[data-working]"));
	speech.onstart?.();
	await ctx.say("Listening. Press to stop dictation.");
	assert.ok(mic.querySelector("[data-working]") === null);
	speech.emit("secret interim", false);
	await settle();
	assert.ok(!document.body.textContent?.includes("secret interim"));
	assert.equal(prompt.textContent, "before after");
	speech.onspeechend?.();
	await ctx.say("Processing speech. Press to stop dictation.");
	assert.ok(mic.querySelector("[data-working]"));
	speech.emit(" first ", true, 0);
	await waitFor(() => assert.equal(prompt.textContent, "before first after"));
	speech.emit("duplicate", true, 0);
	await ctx.page.user.keyboard("{End}");
	speech.emit("last");
	await waitFor(() => assert.equal(prompt.textContent, "before first after last"));
	await ctx.page.user.keyboard("{Control>}{Shift>}{ArrowLeft}{/Shift}{/Control}");
	speech.emit("again");
	await waitFor(() => assert.equal(prompt.textContent, "before first after again"));
	await ctx.page.user.keyboard("{Control>}z{/Control}");
	await ctx.say(changed);
	assert.equal(prompt.textContent, "before first after last");
	assert.equal(speech.aborts, 1);
	assert.equal(speech.onresult, null);
	assert.deepEqual(ctx.sent, []);
});

it("keeps a prefixed phone recognizer's final words delivered after Stop", { timeout: 10000 }, async () => {
	const ctx = await open({ recognition: "prefixed", viewport: PHONE });
	ctx.render();
	const mic = await ctx.button();
	const prompt = await ctx.prompt();
	await ctx.page.user.type(prompt, "before after");
	await ctx.page.user.keyboard("{End}{Control>}{ArrowLeft}{/Control}");
	await tapControl(mic);
	const speech = ctx.latest();
	assert.equal(speech.activated, true);
	assert.equal(speech.lang, "en");
	speech.onstart?.();
	speech.onspeechstart?.();
	await ctx.say("Listening. Press to stop dictation.");
	speech.onspeechend?.();
	await ctx.say("Processing speech. Press to stop dictation.");
	assert.equal(prompt.textContent, "before after");
	await tapControl(mic);
	assert.equal(speech.stops, 1, "Stop asks the engine to return any pending final result");
	await ctx.say(finishing);
	const notice = await ctx.page.screen.findByRole("tooltip");
	assert.equal(notice.textContent, finishing);
	const rect = notice.getBoundingClientRect();
	assert.ok(rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight);
	assert.equal(document.activeElement === prompt, true);
	speech.onaudioend?.();
	speech.emit("spoken words");
	speech.emit("duplicate", true, 0);
	speech.onend?.();
	await ctx.say(stopped);
	assert.equal(speech.aborts, 0);
	assert.equal(mic.getAttribute("aria-pressed"), "false");
	assert.equal(document.activeElement === prompt, true);
	assert.equal(prompt.textContent, "before spoken words after");
	assert.equal(ctx.engines.length, 1);
	assert.deepEqual(ctx.sent, []);
});

it("can finish while listening, cancel pending words and explain an end without finals", async () => {
	const ctx = await open({ recognition: "prefixed", viewport: PHONE });
	ctx.render();
	const mic = await ctx.button();
	const prompt = await ctx.prompt();
	await tapControl(mic);
	const speech = ctx.latest();
	speech.onstart?.();
	await ctx.say("Listening. Press to stop dictation.");
	await tapControl(mic);
	await ctx.say(finishing);
	assert.equal((await ctx.page.screen.findByRole("tooltip")).textContent, finishing);
	assert.equal(mic.getAttribute("aria-pressed"), "true");
	assert.equal(speech.stops, 1);
	assert.equal(speech.aborts, 0);
	// An engine may keep emitting phase changes while its outstanding result is processed.
	speech.onaudioend?.();
	await ctx.say(finishing);
	await tapControl(mic);
	await ctx.say(stopped);
	assert.equal((await ctx.page.screen.findByRole("tooltip")).textContent, stopped);
	assert.equal(speech.aborts, 1);
	assert.equal(speech.stops, 1);
	speech.emit("late after cancel");
	await settle();
	assert.equal(prompt.textContent, "");
	assert.equal(ctx.engines.length, 1);

	await tapControl(mic);
	const second = ctx.latest();
	second.onstart?.();
	second.onaudioend?.();
	await ctx.say("Processing speech. Press to stop dictation.");
	await tapControl(mic);
	await ctx.say(finishing);
	assert.equal(second.stops, 0, "audio has already ended");
	second.emit("unconfirmed", false);
	second.onend?.();
	await ctx.say("The browser returned no words. Press Dictate to try again.");
	assert.equal(prompt.textContent, "");
	assert.equal(second.aborts, 0);
	assert.equal(ctx.engines.length, 2);
	assert.deepEqual(ctx.sent, []);
});

it("cleans up a throwing Stop or speech service failure during finish and allows an explicit retry", async () => {
	const ctx = await open({ recognition: "prefixed", viewport: PHONE });
	ctx.render();
	const mic = await ctx.button();
	const prompt = await ctx.prompt();
	await ctx.page.user.click(mic);
	const first = ctx.latest();
	first.onstart?.();
	first.onStop = () => {
		throw new DOMException("Synthetic stop failure", "InvalidStateError");
	};
	await ctx.page.user.click(mic);
	await ctx.say("Speech recognition failed. Try again or use your keyboard’s dictation.");
	assert.equal(first.stops, 1);
	assert.equal(first.aborts, 1);
	assert.equal(first.onresult, null);
	assert.equal(first.onend, null);
	first.emit("late after throw");
	assert.equal(ctx.engines.length, 1);

	await ctx.page.user.click(mic);
	const second = ctx.latest();
	second.onstart?.();
	await ctx.page.user.click(mic);
	await ctx.say(finishing);
	second.emit("pending when error arrived");
	second.onerror?.({ error: "network" });
	await ctx.say("The browser speech service is unavailable. Try again or use your keyboard’s dictation.");
	assert.equal(second.stops, 1);
	assert.equal(second.aborts, 1);
	assert.equal(second.onresult, null);
	assert.equal(second.onend, null);
	second.emit("late after error");
	await settle();
	assert.equal(prompt.textContent, "");
	assert.equal(ctx.engines.length, 2);

	await ctx.page.user.click(mic);
	const third = ctx.latest();
	third.onstart?.();
	third.emit("successful retry");
	third.onend?.();
	await ctx.say(stopped);
	assert.equal(prompt.textContent, "successful retry");
	assert.equal(ctx.engines.length, 3);
	assert.deepEqual(ctx.sent, []);
});

for (const action of ["click", "default key", "remapped key", "queue key"] as const) {
	it(`drops finals from the native ${action} event and after sending in the same conversation`, async () => {
		const ctx = await open({ keys: action === "remapped key" });
		ctx.render();
		const mic = await ctx.button();
		const prompt = await ctx.prompt();
		await ctx.page.user.type(prompt, "send me");
		await ctx.page.user.click(mic);
		const speech = ctx.latest();
		if (action === "click" || action === "remapped key") {
			speech.onstart?.();
			// Use the toggle without moving the caret away from the editor for the native submit tests.
			mic.click();
			await ctx.say(finishing);
		}
		const fire = () => speech.emit("late during submit");
		if (action === "click") {
			const send = await ctx.button("Send");
			send.addEventListener("click", fire, { once: true });
			await ctx.page.user.click(send);
		} else {
			prompt.addEventListener(
				"keydown",
				(ev) => {
					if (ev.key === "Enter") fire();
				},
				{ signal: AbortSignal.timeout(2000) },
			);
			await ctx.page.user.keyboard(
				action === "remapped key"
					? "{Control>}{Enter}{/Control}"
					: action === "queue key"
						? "{Alt>}{Enter}{/Alt}"
						: "{Enter}",
			);
		}
		await ctx.say(changed);
		assert.deepEqual(ctx.sent, [["send me"]]);
		assert.equal(ctx.how[0]?.whenBusy, action === "queue key" ? "followUp" : "steer");
		assert.equal(prompt.textContent, "");
		await ctx.page.user.type(prompt, "new draft");
		speech.emit("late after new text");
		await settle();
		assert.equal(prompt.textContent, "new draft");
		assert.equal(speech.aborts, 1);
	});
}

it("does not write after a manual edit, an IME start or a separate Stop and restart", async () => {
	const ctx = await open();
	ctx.render();
	const mic = await ctx.button();
	const prompt = await ctx.prompt();
	await ctx.page.user.type(prompt, "write");
	await ctx.page.user.click(mic);
	const first = ctx.latest();
	await ctx.page.user.keyboard("r");
	first.emit("late manual");
	await ctx.say(changed);
	assert.equal(prompt.textContent, "writer");
	await ctx.page.user.click(mic);
	const second = ctx.latest();
	prompt.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
	second.emit("late IME");
	await ctx.say(changed);
	prompt.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
	await ctx.page.user.click(mic);
	const third = ctx.latest();
	third.emit("queued");
	// Finish, cancel, and start in one event turn while the last words are still queued.
	mic.click();
	mic.click();
	mic.click();
	third.emit("late after stop");
	const fourth = ctx.latest();
	fourth.emit("new run");
	await waitFor(() => assert.equal(prompt.textContent, "writer new run"));
	assert.deepEqual([first.aborts, second.aborts, third.aborts, fourth.aborts], [1, 1, 1, 0]);
	assert.deepEqual(ctx.sent, []);
});

it("keeps capture in the current shown composer and revokes callbacks on hide, navigation and unmount", async () => {
	const ctx = await open();
	ctx.render({ second: true });
	await waitFor(() => assert.equal(ctx.page.screen.getAllByRole("button", { name: "Dictate" }).length, 2));
	const [one, two] = ctx.page.screen.getAllByRole("button", { name: "Dictate" });
	assert.ok(one && two);
	await ctx.page.user.click(one);
	const first = ctx.latest();
	await ctx.page.user.click(two);
	const second = ctx.latest();
	assert.equal(first.aborts, 1);
	first.emit("wrong composer");
	await ctx.page.user.click(one);
	const third = ctx.latest();
	assert.equal(second.aborts, 1);
	ctx.render({ second: true, shown: false });
	await waitFor(() => assert.equal(third.aborts, 1));
	assert.ok(one.isConnected, "hidden pane kept its composer mounted");
	third.emit("hidden");
	ctx.render();
	await waitFor(() => assert.ok(ctx.page.screen.queryByRole("button", { name: "Dictate" }) === one));
	await ctx.page.user.click(one);
	const fourth = ctx.latest();
	ctx.render({ conversation: other });
	await waitFor(() => assert.equal(fourth.aborts, 1));
	fourth.emit("wrong conversation");
	await ctx.page.user.click(await ctx.button());
	const fifth = ctx.latest();
	fifth.onstart?.();
	await ctx.page.user.click(await ctx.button());
	await ctx.say(finishing);
	const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
	Object.defineProperty(document, "hidden", { configurable: true, value: true });
	try {
		document.dispatchEvent(new Event("visibilitychange"));
		assert.equal(fifth.aborts, 1);
		fifth.emit("background");
	} finally {
		if (hidden) Object.defineProperty(document, "hidden", hidden);
		else Reflect.deleteProperty(document, "hidden");
	}
	await ctx.say(stopped);
	assert.equal((await ctx.prompt()).textContent, "");
	await ctx.page.user.click(await ctx.button());
	const last = ctx.latest();
	ctx.page.render(null);
	await waitFor(() => assert.equal(last.aborts, 1));
	last.emit("unmounted");
	await settle();
	assert.deepEqual(ctx.sent, []);
});

for (const recognition of ["unsupported", "insecure"] as const) {
	it(`explains keyboard dictation fallback when browser recognition is ${recognition}`, async () => {
		const ctx = await open({ recognition });
		ctx.render();
		const mic = await ctx.button();
		assert.equal(mic.getAttribute("aria-disabled"), "true");
		const description = document.getElementById(mic.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
		assert.match(description, /keyboard dictation/);
		assert.match(description, recognition === "insecure" ? /HTTPS or localhost/ : /does not support/);
		assert.deepEqual(ctx.engines, []);
	});
}

it("announces the localised error when permission disappears without an end event", { timeout: 10000 }, async () => {
	const ctx = await open({ language: "pt-PT", viewport: PHONE });
	ctx.render();
	const mic = await ctx.button("Ditar");
	await ctx.page.user.click(mic);
	const speech = ctx.latest();
	assert.match(speech.lang, /^pt\b/i);
	speech.onstart?.();
	await ctx.say("A ouvir. Prima para parar o ditado.");
	speech.onerror?.({ error: "not-allowed" });
	const errorText = "O reconhecimento de voz foi bloqueado. Verifique as permissões no navegador.";
	await ctx.say(errorText);
	assert.equal((await ctx.page.screen.findByRole("tooltip")).textContent, errorText);
	assert.equal(mic.getAttribute("aria-pressed"), "false");
	assert.equal(speech.aborts, 1);
	assert.equal(speech.onend, null);
	assert.equal(ctx.engines.length, 1);
	assert.ok(ctx.page.errors.length > 0);
	for (const error of ctx.page.errors)
		assert.match(
			JSON.stringify(error),
			/"kind":"fallback","namespace":"(?:pi\.transcript|rcarmo\.powertoys)","locale":"pt"/,
		);
});

for (const viewport of [DESKTOP, PHONE])
	for (const scheme of ["light", "dark"] as const) {
		it(
			`keeps focus, draft and native-size mic at ${viewport.width}px from ${scheme} to the other scheme`,
			{ timeout: 10000 },
			async () => {
				const ctx = await open({ viewport, scheme });
				ctx.render({ busy: true });
				const mic = await ctx.button();
				const agent = await ctx.button("Stop");
				const prompt = await ctx.prompt();
				const micBox = mic.getBoundingClientRect();
				const agentBox = agent.getBoundingClientRect();
				assert.equal(micBox.height, agentBox.height);
				assert.equal(micBox.width, agentBox.width);
				assert.ok(micBox.x + micBox.width <= agentBox.x && micBox.y === agentBox.y);
				assert.ok(matchMedia(`(prefers-color-scheme: ${scheme})`).matches);
				await ctx.page.user.click(prompt);
				await ctx.page.user.tab();
				assert.equal(document.activeElement === mic, true);
				const icon = mic.querySelector("svg");
				const idle = getComputedStyle(mic, "::before").backgroundColor;
				assert.notEqual(getComputedStyle(mic).outlineStyle, "none", "native keyboard focus halo");
				await ctx.page.user.keyboard(" ");
				const speech = ctx.latest();
				speech.onstart?.();
				await ctx.say("Listening. Press to stop dictation.");
				assert.ok(document.activeElement === prompt && mic.querySelector("svg") === icon);
				await waitFor(() => assert.notEqual(getComputedStyle(mic, "::before").backgroundColor, idle));
				assert.equal(mic.getAttribute("aria-pressed"), "true");
				speech.emit("original");
				await waitFor(() => assert.equal(prompt.textContent, "original"));
				speech.onspeechend?.();
				await ctx.say("Processing speech. Press to stop dictation.");
				await changeScheme(scheme === "dark" ? "light" : "dark");
				assert.ok(matchMedia(`(prefers-color-scheme: ${scheme === "dark" ? "light" : "dark"})`).matches);
				assert.ok(document.activeElement === prompt && mic.querySelector("svg") === icon);
				assert.equal(speech.aborts, 0);
				assert.equal(prompt.textContent, "original");
				speech.emit("draft");
				await waitFor(() => assert.equal(prompt.textContent, "original draft"));
				speech.onspeechend?.();
				await ctx.say("Processing speech. Press to stop dictation.");
				await ctx.page.user.tab();
				assert.equal(document.activeElement === mic, true);
				await ctx.page.user.keyboard(" ");
				await ctx.say(finishing);
				assert.equal(speech.stops, 1);
				speech.onend?.();
				await ctx.say(stopped);
				const feedback = await ctx.page.screen.findByRole("tooltip");
				assert.equal(feedback.textContent, stopped);
				const tip = feedback.getBoundingClientRect();
				assert.ok(tip.left >= 0 && tip.right <= innerWidth && tip.top >= 0);
				assert.equal(mic.getBoundingClientRect().x, micBox.x);
				assert.equal(mic.getBoundingClientRect().y, micBox.y);
				assert.equal(document.activeElement === mic, true);
				assert.equal(ctx.agentStops(), 0);
				assert.equal(prompt.textContent, "original draft");
				assert.deepEqual(ctx.sent, []);
			},
		);
	}

it(
	"keeps both phone controls inline by default and after removing the overflowed mic",
	{ timeout: 10000 },
	async () => {
		const ctx = await open({ viewport: PHONE, overflow: true, enabled: false });
		ctx.render();
		const one = await ctx.button("Sibling one");
		const two = await ctx.button("Sibling two");
		const query = (name: string) => ctx.page.screen.queryByRole("button", { name });
		await ctx.page.loaded();
		assert.deepEqual(await ctx.page.readPreference(VoiceDictationPreference), { version: 1, value: false });
		assert.equal(query("Dictate"), null);
		assert.equal(query("More"), null);
		await ctx.page.behavior.setPreference(VoiceDictationPreference, true);
		const more = await ctx.button("More");
		assert.equal(query("Dictate"), null);
		assert.deepEqual(ctx.engines, []);
		await ctx.page.user.click(more);
		await ctx.page.user.click(await ctx.button());
		const speech = ctx.latest();
		await waitFor(() => assert.equal(speech.aborts, 1));
		speech.emit("invisible");
		await settle();
		assert.equal((await ctx.prompt()).textContent, "");
		assert.equal(query("Dictate"), null);
		await ctx.page.behavior.setPreference(VoiceDictationPreference, false);
		await waitFor(() => assert.ok(!more.isConnected));
		assert.equal(query("More"), null);
		assert.ok((await ctx.button("Sibling one")) === one && (await ctx.button("Sibling two")) === two);
		assert.deepEqual(ctx.sent, []);
	},
);

it("disabling dictation unmounts and cancels capture without losing the draft, caret or adjacent controls", async () => {
	const ctx = await open({ overflow: true });
	ctx.render();
	const mic = await ctx.button();
	const next = await ctx.button("Sibling two");
	const prompt = await ctx.prompt();
	await ctx.page.user.type(prompt, "before after");
	await ctx.page.user.keyboard("{End}{Control>}{ArrowLeft}{/Control}");
	await ctx.page.user.click(mic);
	const speech = ctx.latest();
	speech.onstart?.();
	await ctx.say("Listening. Press to stop dictation.");
	await ctx.page.behavior.setPreference(ComposerResizePreference, false);
	await ctx.page.loaded();
	assert.ok((await ctx.button()) === mic);
	assert.equal(speech.aborts, 0);
	const caret = getSelection()?.anchorOffset;
	await ctx.page.behavior.setPreference(VoiceDictationPreference, false);
	await waitFor(() => assert.ok(!mic.isConnected && speech.aborts === 1));
	assert.equal(speech.onresult, null);
	speech.emit("after disable");
	await settle();
	assert.ok(document.activeElement === prompt && (await ctx.button("Sibling two")) === next);
	assert.equal(getSelection()?.anchorOffset, caret);
	assert.equal(prompt.textContent, "before after");
	assert.deepEqual(ctx.sent, []);
	await ctx.page.behavior.setPreference(VoiceDictationPreference, true);
	assert.ok((await ctx.button()) !== mic);
	assert.equal(ctx.engines.length, 1, "re-enabling cannot start a second capture");
});

it("keeps the start-screen composer without a microphone after opt-in", async () => {
	const ctx = await open({ viewport: PHONE });
	ctx.render({ start: true });
	await ctx.prompt();
	await ctx.page.loaded();
	assert.equal(ctx.page.screen.queryByRole("button", { name: "Dictate" }), null);
	assert.deepEqual(ctx.engines, []);
});

it(
	"lets an editor opt in and out through Your preferences, with privacy, pending and refused writes",
	{ timeout: 10000 },
	async () => {
		const ctx = await open({ enabled: false, settings: true });
		ctx.render();
		await ctx.page.user.click(await ctx.button("Open PowerToys preferences"));
		const check = await ctx.page.screen.findByRole<HTMLElement>("checkbox", { name: "Enable voice dictation" });
		await ctx.page.loaded();
		const row = { version: 1, value: false };
		assert.equal(check.getAttribute("aria-checked"), "false");
		assert.match(
			ctx.page.screen.getByText(/Show a microphone in the composer/).textContent ?? "",
			/browser may send audio to its speech service/,
		);
		const write = ctx.page.calls.hold(MyPreferences, "set");
		await ctx.page.user.click(check);
		assert.deepEqual(await write.made, {
			contract: MyPreferences.name,
			method: "set",
			params: { key: VoiceDictationPreference.name },
			args: [{ ...row, value: true }],
		});
		await waitFor(() => assert.equal(check.hasAttribute("data-disabled"), true));
		assert.deepEqual(await ctx.page.readPreference(VoiceDictationPreference), row);
		write.refuse(new Error("Could not save dictation"));
		await ctx.page.screen.findByText("Could not save dictation");
		assert.equal(check.getAttribute("aria-checked"), "false");
		await waitFor(() => assert.equal(check.hasAttribute("data-disabled"), false));
		await ctx.page.user.click(check);
		await waitFor(() => assert.equal(check.getAttribute("aria-checked"), "true"));
		assert.deepEqual(await ctx.page.readPreference(VoiceDictationPreference), { ...row, value: true });
		await ctx.page.user.click(check);
		await waitFor(() => assert.equal(check.getAttribute("aria-checked"), "false"));
		assert.deepEqual(await ctx.page.readPreference(VoiceDictationPreference), row);
		assert.deepEqual(ctx.engines, []);
	},
);
