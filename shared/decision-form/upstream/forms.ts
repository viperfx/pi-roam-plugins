// Verbatim excerpts from Kurowire v0.16.1 (869974225e197ad592db5c8f6eea120a32da1650).
// MIT, Copyright (c) 2026 Aleksandr Pasevin. Full text: ../../kurowire-MIT.txt.
// Sources: questions/form.tsx and questions/place.ts. The scroll selector and wrappers are Pi adapters.

import type { KeyboardEvent } from "react";
import type { Said } from "./kept.ts";

const SCROLLER = "[data-decision-scroll]";

/** How much of what was said before the form stays in sight over it, clear of the fade at the top. */
const BEFORE = 52;
/** The room its buttons take at the lower edge. */
const FOOT = 60;

/** Where `element` is in what `scroller` shows, in its own pixels: a card may be zoomed. */
function placeIn(scroller: HTMLElement, element: HTMLElement) {
	const [outer, inner] = [scroller.getBoundingClientRect(), element.getBoundingClientRect()];
	const scale = outer.width / scroller.offsetWidth || 1;
	return { top: (inner.top - outer.top) / scale, bottom: (inner.bottom - outer.top) / scale };
}

/** Brings `field` of a form into sight, as far as it must. Nothing around the conversation moves. */
export function bringIntoSight(field: HTMLElement): void {
	const scroller = field.closest<HTMLElement>(SCROLLER);
	if (scroller === null) {
		return;
	}
	const { top, bottom } = placeIn(scroller, field.closest<HTMLElement>("li") ?? field);
	const under = bottom + FOOT - scroller.clientHeight;
	if (top < BEFORE || under > 0) {
		scroller.scrollBy({ top: top < BEFORE ? top - BEFORE : Math.min(under, top - BEFORE), behavior: "instant" });
	}
}

/** Puts the keys on question `at`; `undefined`: on the button that sends. */
function focusOn(form: HTMLFormElement | null, at: number | undefined): void {
	const where = at === undefined ? "[data-kurowire-send]" : `[data-question="${at}"] :is(input, textarea)`;
	const field = form?.querySelector<HTMLElement>(where);
	field?.focus({ preventScroll: true });
	if (field) {
		bringIntoSight(field);
	}
}

function onKey(event: KeyboardEvent, onSend: () => void): void {
	if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
		event.preventDefault();
		onSend();
	} else if (event.key === "Escape" && event.currentTarget.closest("[data-kurowire-here]") === null) {
		// What is filled in stays: the keys are the grid's again.
		event.stopPropagation();
		(document.activeElement as HTMLElement | null)?.blur();
	}
}

const LETTER = /^\p{L}$/u;

export function questionActions(
	said: Said,
	choices: readonly string[] | undefined,
	several: boolean,
	onSay: (answer: Said) => void,
	onNext: () => void,
	onWrite: () => void,
) {
	let writing = false;
	const setWriting = (next: boolean) => {
		writing = next;
	};
	const pick = (choice: string) => {
		const has = said.picks.includes(choice);
		const others = several ? said.picks.filter((each) => each !== choice) : [];
		onSay({ ...said, picks: has ? others : [...others, choice] });
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.metaKey || event.ctrlKey || event.altKey || event.target instanceof HTMLTextAreaElement) {
			return;
		}
		const choice = choices?.[Number(event.key) - 1];
		if (choice !== undefined) {
			event.preventDefault();
			pick(choice);
			// The arrows go on from there.
			event.currentTarget
				.querySelectorAll<HTMLElement>("input")
				[Number(event.key) - 1]?.focus({ preventScroll: true });
		} else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
			event.preventDefault();
			onNext();
		} else if (LETTER.test(event.key)) {
			// What one begins to write goes into the field that opens.
			setWriting(true);
		}
	};
	return {
		pick,
		key(event: KeyboardEvent) {
			writing = false;
			onKeyDown(event);
			if (writing || event.defaultPrevented) event.stopPropagation();
			if (writing) onWrite();
		},
	};
}

export { focusOn, onKey };
