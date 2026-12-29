# Changelog

## [0.1.0] - 2026-12-29

- Add the **Kanban** session side-pane (`rcarmo.kanban`) for `.kanban.md` workspace boards while keeping plain `.md` files in **Files**.
- Support lane creation, renaming, reordering and deletion; card creation, multiline editing, completion, archiving, drag-and-drop movement and keyboard movement (`Alt+Arrow` and card menu actions).
- Preserve YAML frontmatter, preamble notes, `## Archive` sections, `%% kanban:settings %%` blocks, BOMs and line endings on save, and open unsupported Markdown structures read-only instead of making lossy writes.
- Follow `[[board]]`, relative path and `[[board|label]]` links across workspace boards, provide **Source** and **Open in Files** access, **Send to Agent** summaries, SHA-256 conflict detection, and `rcarmo__kanban__board__open` / `rcarmo__kanban__board__close` pane tools.
- Share item-relative presence, optional following and guidance while keeping drafts local. Clean panes refresh and dirty panes report conflicts. The session’s Activity list distinguishes Kanban saves from unattributed disk updates.
- Add structured agent reads and guidance and atomic semantic edits with full revision checks. Require the session-local File editor grant for agent saves. Pin Send to Agent previews to the saved revision.
