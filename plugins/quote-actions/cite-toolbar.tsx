// The selection toolbar (design 01) and the cite flow, hosted as a composer part so it has the composer's actions
// (insert a pill, submit). It watches the document selection; while a non-empty selection sits inside an assistant
// answer it floats a toolbar with Cite and a disabled "Ask in side chat". Cite opens the comment popover; Save adds
// the citation pill to the composer, Send adds it and submits.

import { Button, Composer } from "@earendil-works/elanor-react";
import { ForumIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { MentionChip } from "@earendil-works/pi-roam/v1/web/mentions";
import { type ComposerButtonProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { citationChip, removeCitation } from "./citation.ts";
import { type Anchor, CommentPopover } from "./comment-popover.tsx";
import type { CitationSubject } from "./contract.ts";
import { QuoteMarksIcon } from "./icons.tsx";
import { messages } from "./messages.ts";
import { toSide } from "./src/mailbox.ts";
import { SidePane } from "./src/pane-spot.ts";

/** A selection worth citing: where it is, what it says, and the transcript row it came from. */
type Selected = { readonly anchor: Anchor; readonly text: string; readonly source: string | undefined };

/** Reads the current selection if it is non-empty and lies within one assistant answer; else `null`. */
function readAssistantSelection(): Selected | null {
	const selection = window.getSelection();
	if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
	const text = selection.toString().trim();
	if (text === "") return null;
	const range = selection.getRangeAt(0);
	const node = range.commonAncestorContainer;
	const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
	// Both ends share this ancestor, so a selection inside one final answer is wholly within it.
	const answer = element?.closest('[data-transcript-answer="final"]');
	if (!answer) return null;
	const rect = range.getBoundingClientRect();
	if (rect.width === 0 && rect.height === 0) return null;
	const source = answer.closest("[data-row-key]")?.getAttribute("data-row-key") ?? undefined;
	return { anchor: { top: rect.top, left: rect.left, bottom: rect.bottom, width: rect.width }, text, source };
}

const toolbar: CSSProperties = {
	position: "fixed",
	transform: "translateX(-50%)",
	display: "flex",
	alignItems: "center",
	gap: 4,
	padding: 4,
	background: "var(--semantic-color-background-surface, #fff)",
	border: "1px solid var(--semantic-color-border-primary, rgba(0,0,0,0.12))",
	borderRadius: "var(--semantic-dimension-radius-medium, 8px)",
	boxShadow: "var(--semantic-shadow-popup, 0 8px 24px rgba(0,0,0,0.16))",
	zIndex: 2147483000,
};

/** The composer part: it renders nothing inline, only the floating toolbar and popover (portalled to the body). */
export function CiteToolbarHost({ where }: ComposerButtonProps) {
	const { t } = useMessages(messages);
	const actions = Composer.useActions<MentionChip>();
	const side = useSessionSide();
	const session = where.session;
	const canAskOnSide = side !== undefined && session !== undefined;
	// A hidden marker to locate this part's own composer panel, so the Backspace interceptor is scoped to it.
	const marker = useRef<HTMLSpanElement>(null);
	const [selected, setSelected] = useState<Selected | null>(null);
	const [citing, setCiting] = useState<Selected | null>(null);
	// The listeners read the latest "is the popover open" without re-subscribing.
	const citingRef = useRef(false);
	citingRef.current = citing !== null;

	const refresh = useCallback(() => {
		if (citingRef.current) return;
		setSelected(readAssistantSelection());
	}, []);

	useEffect(() => {
		document.addEventListener("selectionchange", refresh);
		window.addEventListener("scroll", refresh, true);
		window.addEventListener("resize", refresh);
		return () => {
			document.removeEventListener("selectionchange", refresh);
			window.removeEventListener("scroll", refresh, true);
			window.removeEventListener("resize", refresh);
		};
	}, [refresh]);

	// Backspace/Delete on a citation pill removes it whole. The composer reverts a mention chip to its `@label` text
	// instead, so when the caret sits next to a citation, intercept the key in capture (before the editor) and delete
	// the whole chip. Scoped to this part's own composer panel so sibling composers don't cross-handle.
	useEffect(() => {
		const root = marker.current?.closest<HTMLElement>("[data-composer]") ?? null;
		if (root === null) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Backspace" && event.key !== "Delete") return;
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			const selection = document.getSelection();
			if (selection === null || selection.rangeCount === 0 || !selection.isCollapsed) return;
			const { anchorNode, anchorOffset } = selection;
			if (anchorNode === null || !root.contains(anchorNode)) return;
			// Extend the caret over the neighbouring unit (a chip is atomic), see what it covers, then put the caret back.
			selection.modify?.("extend", event.key === "Backspace" ? "backward" : "forward", "character");
			let hit: Element | null = null;
			if (selection.rangeCount > 0) {
				const range = selection.getRangeAt(0);
				for (const element of root.querySelectorAll("[data-chip-kind='citation']")) {
					if (range.intersectsNode(element)) {
						hit = element;
						break;
					}
				}
			}
			selection.collapse(anchorNode, anchorOffset);
			const cid = hit?.getAttribute("data-cid");
			if (cid) {
				event.preventDefault();
				event.stopPropagation();
				removeCitation(actions, cid);
			}
		};
		root.addEventListener("keydown", onKeyDown, true);
		return () => root.removeEventListener("keydown", onKeyDown, true);
	}, [actions]);

	const subjectOf = (from: Selected, comment: string): CitationSubject => ({
		cid: crypto.randomUUID(),
		quote: from.text,
		comment,
		source: from.source,
	});

	const add = (from: Selected, comment: string) => {
		actions.insert(citationChip(subjectOf(from, comment)), { space: true });
		actions.focus({ at: "caret" });
	};

	const cancel = () => {
		setCiting(null);
		setSelected(null);
	};

	// "Ask in side chat": open the side chat seeded with the highlighted passage.
	const askOnSide = (passage: string) => {
		if (side === undefined || session === undefined) return;
		toSide.give(session, { passage });
		side.open(SidePane);
		setSelected(null);
	};

	const onSave = (from: Selected) => (comment: string) => {
		add(from, comment);
		cancel();
	};

	const onSend = (from: Selected) => (comment: string) => {
		add(from, comment);
		cancel();
		actions.submit();
	};

	return (
		<>
			<span aria-hidden="true" ref={marker} style={{ display: "none" }} />
			{selected === null || citing !== null
				? null
				: createPortal(
						// biome-ignore lint/a11y/noStaticElementInteractions: a floating bar; its buttons carry the semantics, and the press must not clear the selection.
						<div
							data-quote-actions-toolbar=""
							onMouseDown={(event) => event.preventDefault()}
							style={{
								...toolbar,
								left: selected.anchor.left + selected.anchor.width / 2,
								top: Math.max(8, selected.anchor.top - 44),
							}}
						>
							<Button
								density="compact"
								hierarchy="tertiary"
								iconStart={<QuoteMarksIcon />}
								onClick={() => setCiting(selected)}
								type="button"
							>
								{t("cite")}
							</Button>
							<Button
								density="compact"
								disabled={!canAskOnSide}
								hierarchy="tertiary"
								iconStart={<ForumIcon />}
								onClick={() => askOnSide(selected.text)}
								type="button"
							>
								{t("askSideChat")}
							</Button>
						</div>,
						document.body,
					)}
			{citing === null ? null : (
				<CommentPopover
					anchor={citing.anchor}
					initialComment=""
					onCancel={cancel}
					onSave={onSave(citing)}
					onSend={onSend(citing)}
					withSend
				/>
			)}
		</>
	);
}
