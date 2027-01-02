# Draft keys

Keep a draft open when another pane has already handled the key. For example, Escape can cancel a drag in one Mindmap pane while the other pane has focus in a text field.

## Check the key before acting

Use `keepDraft` from `draft-keys.ts` before changing focus, submitting, cancelling or stopping propagation. Pass the native event. Keep any local composition flag too. Mindmap, Kanban, Plan, Editor, Daisy, the decision form and the workspace finder use this check.

```tsx
onKeyDown={(event) => {
  if (keepDraft(event.nativeEvent)) return;
  if (event.key === "Escape") cancelEdit();
}}
```

The check covers prevented keys, input method composition, key code 229 and repeated Escape. It does not prevent native defaults. The [grid gesture handler](../canvas-gestures/README.md) prevents the cancelling press and its repeats before a search field can clear itself. Pi needs the prevented key to clear a pending shortcut.

## Protect a popup or search

Pass `draftPopup(popup)` to `Popover.Root` from Pi Roam. If closing applies or discards edits, pass `draftPopup({ ...popup, onOpenChange })` and forward the event details to `popup.onOpenChange`. Mindmap uses this for link labels, Daisy for scan options and Send to Agent for unsent notes. The guard cancels a protected Escape close and allows propagation when the popup supplies those controls. It does not block outside clicks, loss of access or an explicit close.

Use `DraftSearch` from `draft-search.tsx` when Escape clears a query. Pi Roam 1.12’s `SearchField` with a clear button also clears on a prevented Escape. `DraftSearch` uses Elanor `Search` and returns focus to the field after a clear. Supply a translated `clearLabel` and set `onClear` to `undefined` when there is nothing to clear. Mindmap limits the query length. Dream controls when to clear results and when to disable the action.

## Test the boundary

Use `handledKey(field)` from `../test/handled-key.ts` to check that a prevented Escape reaches the window. Assert that focus, the draft and the saved value did not change. Send a fresh Escape and check the ordinary action. Run `SELECTED_PLUGINS=mindmap,daisy,dream,kanban,editor,plan COMPONENT_NAME=. bun run test:plugins`. The Mindmap split-pane browser test also checks the actual gesture and file revisions.
