export default {
	group: "collaborate",
	summary: "Keep a focused draft intact when another pane has already handled the key.",
	entry: "Web: [`keepDraft` and `draftPopup`](draft-keys.ts), [`DraftSearch`](draft-search.tsx).",
	caption: "The first Escape reaches Pi to clear any pending shortcut. Neither press writes to a file.",
	html: `<strong>Example · two Mindmap panes</strong>
 <dl class="trace"><dt>Left pane</dt><dd>Editing “Release date” with “date” selected.</dd><dt>Right pane</dt><dd>Dragging three nodes.</dd><dt>First Escape</dt><dd>Cancel the drag. Keep the text, focus and selection.</dd><dt>Next Escape</dt><dd>Discard the inline edit and focus its node.</dd></dl>`,
};
