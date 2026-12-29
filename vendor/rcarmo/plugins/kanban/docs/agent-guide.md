# Work with Kanban boards

Use the Kanban tools to inspect, edit or point out work in a session’s `.kanban.md` boards. Markdown is the source of truth. The tools do not see browser drafts.

## Read and open

Inspect `api("rcarmo__kanban")` in Code Mode. Use `rcarmo__kanban__board__read({ path, machine? })` to get the canonical path, full revision, lanes, cards, links and active views. Relative paths resolve from the conversation’s working folder. For a different machine, pass its ID and a full path. The tools require Work on that machine, a path inside the session’s folders and an enabled switch. They refuse ordinary Markdown and symbolic links that escape those folders.

`rcarmo__kanban__board__open({ path, machine? })` shows the board beside the conversation. If its `machine::path` exceeds Pi Roam’s 200-character route limit, it opens the picker and returns `pickerFallback: true`. Each person still needs their own access. `rcarmo__kanban__board__close({ path?, machine? })` requests closure; use the canonical path returned by `open` or `read`, or omit both inputs for all clean Kanban tabs in this session. `{ requested: true }` is not a closure confirmation. Unsaved drafts and open forms are protected.

## Change a saved board

A person must make a **Kanban** tools override in the session, enable **Change board**, and grant **File editor** to the session’s agents in **Share**. Work or the ordinary **Editor** role alone does not grant writes. An inherited File editor role does not suffice.

Read first. Pass the canonical `machine` and `path`, complete `expectedRevision` and an `operations` list to `rcarmo__kanban__board__change`. For example, with `board` from `read`:

```ts
await tools.rcarmo__kanban__board__change({
  machine: board.machine,
  path: board.path,
  expectedRevision: board.revision,
  operations: [
    { op: "set_checked", card: { id: board.lanes[0].cards[0].id }, checked: true },
    { op: "add_lane", title: "Review", clientId: "review" },
    { op: "add_card", lane: { id: "new:review" }, title: "Review the completed task" },
  ],
});
```

- Lane operations: `add_lane`, `rename_lane`, `move_lane`, `delete_lane`. Deleting a populated lane requires `allowNonEmpty: true`.
- Card operations: `add_card`, `edit_card`, `set_checked`, `move_card`, `archive_card`, `restore_card`, `delete_card`, `delete_archived_card`.
- Prefer IDs from the current `read`. For new items, use a unique `clientId` and refer to it as `new:<clientId>` later in the same batch. Positions are zero-based; after positions shift, target items by ID. If you use `expectedTitle`, pass the whole title, including continuations.
- A batch of up to 64 operations makes one revision-checked save. A refused operation leaves the file unchanged. On `conflict`, read again and reconsider the operations. Do not retry stale IDs or fall back to writing raw Markdown.
- Boards are limited to 2 MiB. Structured reads are limited to files up to 256 KiB and results up to 512 KiB. Unsupported Markdown opens read-only; the tools cannot create new files.

## Guide people without editing

Call `rcarmo__kanban__board__guide({ machine, path, guide })` with the canonical target and `guide.revision` from `read`. Use item IDs for `focusTargetId`, `highlights` and `callouts: [{ targetId, text }]`. A `point` has `kind` (`lane`, `card` or `archive`), `targetId`, and item-relative `rx` and `ry` from `0` to `1`. Use `clear: true` to remove your guidance. It expires after five minutes or when the revision changes. Dismissing a guide hides it in that person’s tab until you send new guidance. Keep callouts short and free of private information.

A person still chooses **Save**, **Revert**, **Reload disk**, **Send to Agent** and whether to follow a cursor in the pane. **Send to Agent** verifies that the board is still accessible and its saved revision still matches the preview. It shares a path, revision, counts and an optional saved card summary and ID, not the draft. The session’s **Activity** list is temporary. Writes outside that session’s Kanban controls appear as disk updates without an author. A batch has one saved result, not intermediate previews or individual undo steps.
