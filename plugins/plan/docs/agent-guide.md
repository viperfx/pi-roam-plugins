# Update a shared session plan

When someone wants a checklist or a progress update, read the session’s existing plan first. Keep other people’s steps and mark work complete only after checking the result.

## Make a small change

Inspect `api("rcarmo__plan")` in Code Mode. Use `rcarmo__plan__read({})` to get `plan`, `markdown` and `revision`. The checklist belongs to the whole session, survives conversation resets and can affect when a linked goal stops.

For example, after verifying the named step, use a unique match and guard against concurrent edits:

```
const current = await tools.rcarmo__plan__read({});
return tools.rcarmo__plan__patch({
  expectedRevision: current.revision,
  patches: [{ operation: "update", match: "Check totals", status: "completed" }]
});
```

Batch `add`, `update` or `remove` operations by unique text or 1-based index. Keep at most one `in_progress` step; others are `pending` or `completed`. `patch` skips fenced code and quoted examples. It puts a sibling after the anchor’s notes and children, and refuses to remove a task with attached content. Use `rcarmo__plan__edit` to move or remove that content explicitly. Send at most 256 patches or edits per call. On conflict, read again and reconcile before retrying.

## Replace or share

Confirm before replacing shared work with `rcarmo__plan__update` (structured steps), `rcarmo__plan__write` (Markdown, up to 64 KiB) or `rcarmo__plan__reset` (five starter items). Pass `expectedRevision` each time. New writes accept up to 512 tasks with 4,000 characters each. Legacy reads retain every status; use the raw Markdown to recover a long label.

People need Read to follow and Send to edit or submit. A successful tool mutation can show the last six steps of the read-only checklist in the conversation while that revision is current, with the number of earlier steps above them. **Open Plan** opens or focuses the pane for the person who clicks it. It does not publish a draft or send a request. **Save and send** is a separate pane action that can steer a running turn. `rcarmo__plan__pane__close({})` requests closure but leaves unsaved drafts open.
