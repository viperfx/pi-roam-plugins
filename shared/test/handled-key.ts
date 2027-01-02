import assert from "node:assert/strict";

/** Model an earlier gesture cancelling in window capture. Pi still needs the key on window bubble. */
export function handledKey(target: Element, key = "Escape") {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true });
	let bubbled = false;
	const observe = (e: KeyboardEvent) => {
		if (e === event) bubbled = true;
	};
	window.addEventListener("keydown", observe);
	try {
		event.preventDefault();
		target.dispatchEvent(event);
		assert.ok(bubbled, `handled ${key} still reaches the command dispatcher`);
	} finally {
		window.removeEventListener("keydown", observe);
	}
}
