import type { Popup } from "@earendil-works/pi-roam/v1/web";

/** Leave consumed keys, composition and a held Escape to the original handler. */
export function keepDraft(event: KeyboardEvent): boolean {
	return (
		event.defaultPrevented || event.isComposing || event.keyCode === 229 || (event.key === "Escape" && event.repeat)
	);
}

// Pi guarantees the native event. Base UI also supplies cancellation and propagation controls.
type PopupChange = { readonly event: Event; cancel?(): void; allowPropagation?(): void };

/** Guard the close before a controlled popup discards or commits its draft. */
export function draftPopup(popup: Popup): Popup {
	return {
		...popup,
		onOpenChange(open, details?: PopupChange) {
			const event = details?.event;
			if (!open && event instanceof KeyboardEvent && event.key === "Escape" && keepDraft(event)) {
				details?.cancel?.();
				// The host dispatcher still needs the prevented event to clear a pending chord.
				details?.allowPropagation?.();
				return;
			}
			popup.onOpenChange(open, details);
		},
	};
}
