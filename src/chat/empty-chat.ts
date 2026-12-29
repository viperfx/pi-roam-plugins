// A place in an empty conversation, under "Start of conversation": an element of its own at the end of the
// transcript's column. Pi Roam offers none, so the column is found by the transcript's own markers.

import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { type RefObject, useLayoutEffect, useState } from "react";

/** How long the transcript may take to draw before the caller shows its content elsewhere. */
const WAIT_MS = 3_000;

/**
 * The element to draw into while `conversation` shows (none given: nothing is looked for): `undefined` until the
 * transcript is there, `"none"` where it isn't found. `anchor` is any element of the same session's view.
 */
export function useEmptyChat(
	anchor: RefObject<HTMLElement | null>,
	conversation: ConversationKey | undefined,
): HTMLElement | "none" | undefined {
	const [found, setFound] = useState<HTMLElement | "none">();
	useLayoutEffect(() => {
		const view = conversation === undefined ? null : anchor.current?.closest("[data-coding-session]");
		if (conversation === undefined) return;
		if (view === null || view === undefined) {
			setFound("none");
			return;
		}
		const host = document.createElement("div");
		const place = () => {
			// The transcript draws anew when its pane moves: the element follows it.
			if (host.isConnected) return;
			const column = columnOf(view.querySelector(`[data-transcript="${CSS.escape(conversation)}"]`));
			if (column === undefined) return;
			column.append(host);
			setFound(host);
		};
		const observer = new MutationObserver(place);
		observer.observe(view, { childList: true, subtree: true });
		place();
		const timer = setTimeout(() => {
			if (!host.isConnected) setFound("none");
		}, WAIT_MS);
		return () => {
			clearTimeout(timer);
			observer.disconnect();
			host.remove();
			setFound(undefined);
		};
	}, [anchor, conversation]);
	return found;
}

/** The transcript's column: what its scroller holds. */
function columnOf(transcript: Element | null): Element | undefined {
	return transcript?.querySelector("[data-transcript-scroller] > [data-selectable]") ?? undefined;
}
