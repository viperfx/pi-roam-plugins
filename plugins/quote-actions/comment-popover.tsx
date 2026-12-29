// The cite comment popover (design 02): a comment field, Cancel, Save ⏎ and, in the cite flow, Send ⌘⏎. Floats near
// the passage or the pill it edits, portalled to the body so no transcript overflow clips it, and flips above the
// anchor when there isn't room below. Enter saves, Cmd/Ctrl+Enter sends, Escape and an outside press cancel.

import { Button, TextArea } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { type CSSProperties, type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { messages } from "./messages.ts";

/** A box in viewport coordinates, as `getBoundingClientRect` gives it. */
export type Anchor = { readonly top: number; readonly left: number; readonly bottom: number; readonly width: number };

const WIDTH = 360;
const MARGIN = 8;

export type CommentPopoverProps = {
	readonly anchor: Anchor;
	readonly initialComment: string;
	/** Whether to show Send (the cite flow does; editing an existing pill does not). */
	readonly withSend: boolean;
	readonly onSave: (comment: string) => void;
	readonly onSend?: (comment: string) => void;
	readonly onCancel: () => void;
};

const card: CSSProperties = {
	position: "fixed",
	width: WIDTH,
	maxWidth: `calc(100vw - ${2 * MARGIN}px)`,
	boxSizing: "border-box",
	display: "flex",
	flexDirection: "column",
	gap: 12,
	padding: 12,
	background: "var(--semantic-color-background-surface, #fff)",
	border: "1px solid var(--semantic-color-border-primary, rgba(0,0,0,0.12))",
	borderRadius: "var(--semantic-dimension-radius-medium, 10px)",
	boxShadow: "var(--semantic-shadow-popup, 0 8px 24px rgba(0,0,0,0.16))",
	zIndex: 2147483000,
};

const footer: CSSProperties = { display: "flex", alignItems: "center", gap: 8, justifyContent: "flex-end" };
const hint: CSSProperties = { marginInlineStart: 6, opacity: 0.6 };

export function CommentPopover({ anchor, initialComment, withSend, onSave, onSend, onCancel }: CommentPopoverProps) {
	const { t } = useMessages(messages);
	const [comment, setComment] = useState(initialComment);
	const ref = useRef<HTMLDivElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const [placed, setPlaced] = useState<{ readonly left: number; readonly top: number } | null>(null);

	// Place it once it is measured: below the anchor when it fits, else above, else clamped into the viewport.
	useLayoutEffect(() => {
		const element = ref.current;
		if (element === null) return;
		const height = element.offsetHeight;
		const left = Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - WIDTH - MARGIN));
		const below = anchor.bottom + MARGIN;
		const above = anchor.top - MARGIN - height;
		const top =
			below + height <= window.innerHeight - MARGIN
				? below
				: above >= MARGIN
					? above
					: Math.max(MARGIN, window.innerHeight - height - MARGIN);
		setPlaced({ left, top });
	}, [anchor]);

	// Focus the comment field once the card is placed and visible (autofocus alone misses while it starts hidden), the
	// caret at the end so an edit can append.
	useLayoutEffect(() => {
		if (placed === null) return;
		const element = field.current;
		if (element === null) return;
		element.focus();
		const end = element.value.length;
		element.setSelectionRange(end, end);
	}, [placed]);

	// Escape anywhere and a press outside the card cancel. The opening click already settled before this mounts.
	useLayoutEffect(() => {
		const onKey = (event: globalThis.KeyboardEvent) => {
			if (event.key === "Escape") onCancel();
		};
		const onDown = (event: PointerEvent) => {
			if (ref.current !== null && !ref.current.contains(event.target as Node)) onCancel();
		};
		document.addEventListener("keydown", onKey, true);
		document.addEventListener("pointerdown", onDown, true);
		return () => {
			document.removeEventListener("keydown", onKey, true);
			document.removeEventListener("pointerdown", onDown, true);
		};
	}, [onCancel]);

	const save = () => onSave(comment);
	const send = () => (onSend ?? onSave)(comment);

	const onFieldKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key !== "Enter" || event.shiftKey) return;
		event.preventDefault();
		if (withSend && (event.metaKey || event.ctrlKey)) send();
		else if (!event.metaKey && !event.ctrlKey) save();
	};

	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: a floating surface; its controls carry the semantics.
		<div
			ref={ref}
			data-quote-actions-popover=""
			onMouseDown={(event) => event.stopPropagation()}
			style={{
				...card,
				left: placed?.left ?? -9999,
				top: placed?.top ?? -9999,
				visibility: placed === null ? "hidden" : "visible",
			}}
		>
			<TextArea
				aria-label={t("commentPlaceholder")}
				onKeyDown={onFieldKey}
				ref={field}
				onValueChange={setComment}
				placeholder={t("commentPlaceholder")}
				rows={3}
				value={comment}
			/>
			<div style={footer}>
				<Button hierarchy="tertiary" onClick={onCancel} type="button">
					{t("cancel")}
				</Button>
				<Button hierarchy="primary" onClick={save} type="button">
					{t("save")}
					<span style={hint}>⏎</span>
				</Button>
				{withSend ? (
					<Button hierarchy="secondary" onClick={send} type="button">
						{t("send")}
						<span style={hint}>⌘⏎</span>
					</Button>
				) : null}
			</div>
		</div>,
		document.body,
	);
}
