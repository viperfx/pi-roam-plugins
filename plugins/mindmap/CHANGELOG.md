# Changelog

## [0.2.0] - 2026-12-29

- Refresh clean panes on disk changes and retain private drafts when a save conflicts. Follow viewers, inspect recent saved changes and see revision-bound cursors, highlights and callouts in the active session.
- Add agent read, SVG view, guidance and revision-checked node, link and layout batches. Writes require a session-local **File editor** grant, machine **Work** and a file inside the session folders.
- Keep materialised node IDs through undo and link removal, retain actionable drafts after write access is lost, and list guidance callouts for offscreen and collapsed nodes.
- Add **Send to Agent** with a saved path, revision and selection preview. Preserve supported YAML forms and refuse visual edits when formatting cannot round-trip.

## [0.1.0] - 2026-12-29

- Add the **Mindmap** session side pane (`rcarmo.mindmap`) for `.mindmap.yaml` and `.mindmap.yml` files while keeping general YAML files in **Files**.
- Support node creation, inline Markdown editing, deletion, sibling reordering, keyboard and drag-and-drop reparenting with cycle refusal, undo/redo, and labelled cross-references.
- Provide **Horizontal**, **Vertical**, **Radial** and **Force** layouts, zoom and fit controls, live light/dark theme updates without losing focus or drafts, and offline **Export SVG** and **Export PNG** downloads.
- Enforce machine **Read** / **Use** access, pre- and post-canonicalisation suffix checks, diagnostics with source fallback for malformed or inconsistent YAML, optimistic revision checks on save, and `rcarmo__mindmap__pane__open` / `rcarmo__mindmap__pane__close` tools.
