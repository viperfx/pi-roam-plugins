# Mindmap

Open `.mindmap.yaml` and `.mindmap.yml` files in the **Mindmap** session pane to edit node trees and cross-references, or work on the same saved map with people and agents in the session.

[![Mindmap session pane showing an architecture mind map in horizontal layout with Markdown node formatting, layout controls and a dashed cross-reference link.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/mindmap-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/mindmap-pane.png)

## Open a mind map

Choose **Mindmap** from a session pane’s **+** menu, run **Open mind map**, or enter a `.mindmap.yaml` or `.mindmap.yml` path in the top bar. Opening a target that already has a **Mindmap** tab in the area focuses that tab instead of creating a duplicate.

General `.yaml` and `.yml` files keep their normal **Files** viewers. Selecting a non-mindmap file in the **Mindmap** path bar opens it in **Files**. At any time, choose **YAML source** to inspect the current YAML in a selectable pane or **Open in Files** to open the underlying file in **Files**.

## Edit nodes, layouts and cross-references

- Press `Tab` and `Shift+Tab` to move keyboard focus into and out of the tree without modifying the file. Inside the tree, press the arrow keys to move between nodes; if a focused node sits outside the visible viewport, the canvas pans to keep it in view.
- Select **Add child** (`Ctrl+Enter` / `Cmd+Enter`) or **Add sibling** (`Shift+Enter`) to insert nodes, **Edit node** (`Enter`, `F2`, or double-click) to edit Markdown text (`Enter` applies, `Shift+Enter` adds a line break, `Escape` cancels), and **Delete node** (`Delete` or `Backspace`) to remove a branch and its incident cross-references.
- Press `Alt+Left` to promote a node one level, `Alt+Up` or `Alt+Down` to reorder siblings, `Space` to collapse or expand a branch, and `Ctrl+Z` / `Ctrl+Shift+Z` (or **Undo** and **Redo**) to step through edit history. `Ctrl+X`, `Ctrl+C` and `Ctrl+V` cut, copy and paste subtrees with fresh node IDs while preserving collapsed branches and subtree cross-references.
- Drag a node onto another node or open **Move to…** from the toolbar to reparent it with the pointer or keyboard. Reparenting refuses moves that would place a node inside its own subtree, and cancelled pointer gestures (`Escape` or `pointercancel`) leave the map unchanged. Dragging a node onto empty canvas stores manual coordinates; **Reset positions** clears manual overrides.
- Hold `Ctrl` (or `Cmd`) and drag between two nodes, or open **Links** in the toolbar, to add, label or remove directed cross-references drawn as dashed arcs distinct from parent-child connectors.
- Switch between **Horizontal**, **Vertical**, **Radial** and **Force** in the layout control. Adjust the viewport with **−**, **+**, mouse-wheel zoom and **Fit to view** without changing the saved node hierarchy.
- Node cards render Markdown formatting through Elanor’s Markdown renderer. Raw HTML tags display as plain text and Markdown images appear as labelled links without fetching external URLs.

## Work on a map together

**People** shows viewers of this file in the same session. Follow a viewer to track their viewport, not their selection. Pan, zoom or use the keyboard to stop following. An agent can point to saved nodes or mark them with highlights. Open **Guidance** to read callouts, including those for offscreen or collapsed nodes. Use **Dismiss guidance** to hide the current guidance without affecting anyone else.

A clean pane refreshes when the file changes. **Activity** shows recent saved changes and can locate affected nodes and links on the current revision. Writes from outside this session appear as **External file update** without a person or agent identity. For browser saves and external edits to maps with implicit IDs, Mindmap can report a file update without a node or link to locate. Agent edits can identify specific changes because the batch tracks which nodes survive. Presence and up to 40 recent changes per open room are held in memory, not in the file or a permanent audit log. A different session editing the same file sees the saved bytes, not your cursors or guidance.

**Send to Agent** opens a preview of the saved map path, revision and selected node. It targets the pane’s conversation and lets you add a note. The preview does not include private drafts, and Mindmap refuses to send it if the file revision or source access changed since you opened it.

## Export

Open **Export** and choose **Export SVG** or **Export PNG** to download the current map in the active light or dark scheme (`<name>-mindmap.svg` or `<name>-mindmap.png`, capped at 4,096 pixels per side). Exports run in the browser and never write to the workspace.

## How Mindmap reads and saves YAML

The server checks live workspace and machine permissions on each read and save, validates both the requested path and the canonical path after resolving symbolic links, and serialises saves per target inside the server facet.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Tools["`**Agent tools**
Read · change · guide`"]
  Pane["`**Mindmap pane**
Edit · follow · export`"]
  Server["`**Server**
Access · revision check`"]
  File["`**Session machine**
Saved YAML`"]
  Tools <--> Server
  Pane <--> Server
  Server <--> File
```

Mindmap accepts UTF-8 files up to 2 MiB (both raw and serialised) containing up to 2,000 nodes, 2,000 cross-references, 64 levels of nesting, and finite node coordinates within `±100,000`. It reads two YAML forms: canonical document envelopes (`version: 1`, `layout`, `root` with `id: root` and `text`, and optional `links`) and root-node shorthand files (`title` or `text` with `children`). Its editable output preserves exact source coordinates, `collapsed: false`, verbatim `image` strings, `---` / `...` document markers, a leading UTF-8 byte-order mark, and `\r\n` or `\n` line endings. Valid YAML that would reformat on save, such as a quoted scalar whose quotes the serializer would remove, opens read-only. Adding a link may add IDs to the referenced nodes so the references survive reordering. YAML parsing uses `yaml` (ISC licence).

Readers with machine **Read** access open maps in **Read-only** mode and can expand or collapse branches locally, switch layouts locally, inspect **YAML source** and export SVG or PNG. Saving requires machine **Use** access. Read-only layout and branch previews never become part of a later save. If access is lost with edits waiting to save, the pane keeps your draft and lets you retry after access returns. Valid edits autosave sequentially against a SHA-256 revision bound to the canonical path and raw bytes. `ExecutionEnv.writeFile` has no kernel-level compare-and-swap, so an external process can still write between the revision re-read and `writeFile`.

When a file has syntax errors, unsupported properties, duplicate node IDs, cross-references to undeclared node IDs, or YAML constructs that would be lost on re-serialisation (`#` comments, `%YAML` / `%TAG` directives, `&` anchors, `*` aliases, explicit `!` tags or multi-document streams), **Mindmap** displays line-numbered diagnostics alongside the escaped YAML source and **Open in Files** without writing over the file. On an incoming disk change, removed target or write refusal, the pane keeps private edits in memory, confirms before **Reload from disk**, disables **Overwrite file** if the external disk file is malformed, and blocks agent close requests while any edit, link draft or write remains active.

Agents can read maps, render SVG or publish temporary guidance through the tools described in the Mindmap agent guide in Pi Roam’s **Docs**. To allow edits, make a **Mindmap** tool override in this session and grant **File editor** to its agents in **Share**. The agents also need machine **Work** in the session folders. Agent edits apply to an exact saved revision and do not write into a person's open form. The cursor may point out saved targets before a batch, but the tree changes only after the save; there are no intermediate structural previews.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.mindmap
```
