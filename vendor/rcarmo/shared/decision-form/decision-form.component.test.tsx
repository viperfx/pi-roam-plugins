import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { useState } from "react";
import { handledKey } from "../test/handled-key.ts";
import { DecisionForm } from "./decision-form.tsx";
import type { Reply, SubmittedReply } from "./decisions.ts";
import { CHECKLIST } from "./fixtures.ts";
import { PREVIEW_LABELS as labels } from "./labels.ts";

it("uses Kurowire’s row keys and focus without sending hidden values or changing the draft", async () => {
	const page = await componentPage({ builtIns: [], viewport: { width: 400, height: 680, phone: true } });
	const outgoing: SubmittedReply[] = [];
	const parentKeys: string[] = [];
	const initial: Reply = { each: { name: { picks: [], words: "Private name" } }, all: "Private general answer" };
	function Fixture() {
		const [reply, setReply] = useState(initial);
		const [limited, setLimited] = useState(false);
		const [pending, setPending] = useState(false);
		return (
			// biome-ignore lint/a11y/noStaticElementInteractions: observes bubbling to a host composer stand-in.
			<div onKeyDown={(event) => parentKeys.push(event.key)}>
				<button
					onClick={() => {
						setLimited(!limited);
						setPending(false);
					}}
					type="button"
				>
					Change review
				</button>
				<DecisionForm
					choicesOnly={limited}
					choiceMarkdown={(_id, choice) => ({
						title: `**${choice}**`,
						lines: [
							"*Test* `inline` ~~label~~",
							"[link](https://example.test/) ![alt](https://example.test/a)",
							"<button>unsafe</button>",
						],
					})}
					decision={CHECKLIST}
					labels={labels}
					{...(limited ? { left: ["first"] } : {})}
					mode={limited ? "compact" : "full"}
					onReply={setReply}
					onSubmit={(reply) => {
						outgoing.push(reply);
						setPending(true);
					}}
					reply={
						limited
							? {
									...reply,
									each: {
										...reply.each,
										first: { picks: reply.each.first?.picks ?? [], words: "Hidden note" },
									},
								}
							: reply
					}
					status={{ kind: pending ? "pending" : "open" }}
				/>
			</div>
		);
	}
	page.render(<Fixture />);
	const change = await page.screen.findByText("Change review");
	const form = document.querySelector("form")!;
	const row = (id: string) => form.querySelector(`[data-question-id="${id}"]`)!;
	const first = row("first").querySelector<HTMLInputElement>("input")!;
	const press = (target: HTMLElement, key: string, extra: KeyboardEventInit = {}) =>
		target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
	assert.ok(page.screen.getByRole("radio", { name: /^Run the tests\s*, Suggested$/ }) === first);
	const label = first.closest("label")!;
	assert.equal(label.querySelector("strong")?.textContent, "Run the tests");
	assert.equal(label.querySelector("code")?.textContent, "inline");
	assert.ok(label.querySelector("em") && label.querySelector("s"));
	assert.ok(!label.querySelector("a, img, button, [tabindex], [src], [href]"));
	first.focus();
	let preventScroll: boolean | undefined;
	const nativeFocus = first.focus.bind(first);
	first.focus = (options) => {
		preventScroll = options?.preventScroll;
		nativeFocus(options);
	};
	press(first, "1");
	assert.equal(preventScroll, true);
	press(first, "Enter");
	assert.equal(document.activeElement === row("also").querySelector("input"), true);
	press(first, "A", { shiftKey: true });
	const words = await page.screen.findByRole("textbox", {
		name: labels.wordsFor(CHECKLIST.questions[0]!.question),
	});
	assert.equal(document.activeElement === words, true);
	handledKey(words);
	assert.equal(document.activeElement === words, true);
	assert.deepEqual(parentKeys.splice(0), ["Escape"]);
	assert.deepEqual(outgoing, []);

	await page.user.click(change);
	assert.equal(form.querySelector("[data-decision-general]") === null, true);
	const remaining = row("first").querySelector<HTMLInputElement>("input")!;
	remaining.focus();
	press(remaining, "A");
	assert.ok(!form.querySelector("textarea"), "choices-only rows cannot reveal a hidden note");
	press(remaining, "Enter");
	assert.equal(document.activeElement === form.querySelector("[data-kurowire-send]"), true);
	assert.deepEqual(outgoing, [], "a partial multi-question decision still requires explicit Send");
	const send = await page.screen.findByRole("button", { name: "Send" });
	await page.user.click(send);
	assert.equal(
		form.querySelector("[data-kurowire-send]") === send,
		true,
		"pending keeps the person’s action in place",
	);
	assert.equal(remaining.disabled, true);
	press(send, "Enter", { ctrlKey: true });
	assert.deepEqual(outgoing, [{ each: { first: { picks: ["Run the tests"], words: "" } } }]);
	await page.user.click(change);
	assert.equal(form.querySelector<HTMLTextAreaElement>("[data-decision-general] textarea")?.value, initial.all);
	assert.equal(row("name").querySelector("textarea")?.value, initial.each.name?.words);
});

it("suggests only unpicked choices and retains hidden notes in the private draft", async () => {
	const page = await componentPage({ builtIns: [] });
	const initial: Reply = {
		each: { first: { picks: [], words: "Private note" }, also: { picks: ["Announcement"], words: "Keep me" } },
		all: "Private general answer",
	};
	const updates: Reply[] = [];
	const outgoing: SubmittedReply[] = [];
	function Fixture() {
		const [reply, setReply] = useState(initial);
		return (
			<DecisionForm
				choicesOnly
				decision={CHECKLIST}
				labels={labels}
				left={["first", "also"]}
				onReply={(value) => {
					updates.push(value);
					setReply(value);
				}}
				onSubmit={(value) => outgoing.push(value)}
				reply={reply}
				status={{ kind: "open" }}
			/>
		);
	}
	page.render(<Fixture />);
	await page.user.click(await page.screen.findByRole("button", { name: "Rest as suggested" }));
	assert.deepEqual(updates, [
		{ ...initial, each: { ...initial.each, first: { picks: ["Run the tests"], words: "Private note" } } },
	]);
	await page.user.click(page.screen.getByRole("button", { name: "Send" }));
	assert.deepEqual(outgoing, [
		{ each: { first: { picks: ["Run the tests"], words: "" }, also: { picks: ["Announcement"], words: "" } } },
	]);
});
