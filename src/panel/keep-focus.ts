// A thread's row moves between groups by what the thread does, also under the reader's hands: with their answer it goes to
// Working. The focus in it would go with the old row, so it is brought back to the thread wherever its row is now.

import type { RefObject } from "react";
import { useEffect, useRef } from "react";

/** Keeps the focus in `list` with the thread whose row (`data-projects-row-of`) had it last. */
export function useKeepFocus(list: RefObject<HTMLElement | null>): void {
	const thread = useRef<string>(undefined);
	useEffect(() => {
		// Where the reader goes: a row removed under the focus tells of neither.
		const note = ({ target }: Event) => {
			const row = target instanceof Element ? target.closest<HTMLElement>("[data-projects-row-of]") : null;
			thread.current = row !== null && list.current?.contains(row) === true ? row.dataset.projectsRowOf : undefined;
		};
		document.addEventListener("focusin", note);
		document.addEventListener("pointerdown", note, true);
		return () => {
			document.removeEventListener("focusin", note);
			document.removeEventListener("pointerdown", note, true);
		};
	}, [list]);
	// After every render: any may have moved the row.
	useEffect(() => {
		const { activeElement } = document;
		if (thread.current === undefined || (activeElement !== null && activeElement !== document.body)) return;
		const row = list.current?.querySelector<HTMLElement>(`[data-projects-row-of="${CSS.escape(thread.current)}"]`);
		// A form sends its answer with the focus lost: only once it is gone does the row take it.
		if (row === null || row === undefined || row.querySelector("form") !== null) return;
		row.querySelector<HTMLElement>("[data-projects-thread]")?.focus({ preventScroll: true });
	});
}
