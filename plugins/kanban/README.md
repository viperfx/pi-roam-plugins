# Kanban

Open `.kanban.md` workspace files in a dedicated **Kanban** session pane to read lanes, edit cards and move work between columns while saving directly back to Markdown.

[![Kanban side-pane showing Backlog, In Progress and Done lanes for sprint.kanban.md, with an Ops roadmap board link, a multiline card, a completed card and a collapsed Archive bar.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/kanban-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/kanban-pane.png)

## Open a board without taking over plain Markdown

Choose **Kanban** from a session’s `+` menu (or run **Open kanban board** from the command palette) and pick any `.kanban.md` file in the workspace finder. Plain `.md` files keep their normal **Files** viewer.

To inspect the underlying text at any time:

- Switch the toolbar toggle from **Board** to **Source** to read the exact Markdown (including any unsaved draft changes) in a selectable `<pre>` view.
- Choose **Open in Files** to open the same path in Pi Roam’s native **Files** pane.

## Edit lanes, cards and board links

With **Use** access to the machine, changes stay in a local draft until you choose **Save** (or press `Cmd+S` / `Ctrl+S`). **Revert** restores the last opened or saved snapshot without rereading disk.

- **Lanes:** Choose **Add lane** to append a `## ` heading. Use a lane’s `⋯` menu to **Rename lane**, **Move lane left**, **Move lane right** or **Delete lane** (populated lanes ask for confirmation first).
- **Cards:** Choose **Add card** at the bottom of a lane, tick a card’s checkbox to toggle `- [ ]` and `- [x]`, or open a card’s `⋯` menu for **Edit card**, **Move card up**, **Move card down**, **Move to `<Lane>`**, **Archive card** and **Delete card**. `Shift+Enter` adds indented continuation lines inside a card; `Enter` applies the edit and `Escape` cancels.
- **Drag and keyboard movement:** Drag any card by its grip to reorder within a lane or drop into another lane. With focus on a card’s grip, press `Alt+ArrowUp` or `Alt+ArrowDown` to reorder within the lane, `Alt+ArrowLeft` or `Alt+ArrowRight` to move to an adjacent lane while keeping focus, and `e` or `F2` to edit.
- **Board links:** Card text supports `[[board]]`, relative paths such as `[[../shared/backlog]]`, custom labels with `[[../shared/backlog|Shared backlog]]`, and relative Markdown links to `.kanban.md` files. Clicking a link resolves it in the current board’s workspace context and opens or focuses its **Kanban** tab, or reports an inline error when the target is missing or outside your folder access.

Here is a minimal starter board you can paste into any `*.kanban.md` file:

```md
---

## Backlog

- [ ] Explore new ideas
- [ ] Read the docs

## In Progress

- [ ] Set up workspace
- [ ] Try the kanban editor

## Done

- [x] Ship initial board
```

## Preserve surrounding Markdown and handle conflicts

Kanban preserves UTF-8 byte-order marks, LF or CRLF line endings, leading YAML frontmatter or preamble prose before the first `## ` lane, `---` + `## Archive` sections, and trailing `%% kanban:settings ... %%` blocks. If a `.kanban.md` file contains malformed frontmatter or non-task content inside a lane that cannot round-trip without data loss, it opens **Read-only (unsupported Markdown)** with a line-numbered diagnostic so you can inspect **Source** or **Open in Files** safely.

## How board reads and saves work

Every read, link lookup and save checks your live machine and folder access on the server. Saving re-reads the regular file (`noFollow`) and verifies its path-bound SHA-256 revision before writing.

```mermaid
---
config:
  flowchart:
    curve: step
    rankSpacing: 34
    nodeSpacing: 28
---
flowchart LR
  File["`**.kanban.md file**
Workspace machine`"]
  Server["`**Pi Roam server**
Check access and SHA-256`"]
  File <--> Server
  subgraph Client["Browser"]
    Board["`**Board view**
Lanes, cards and links`"]
    Source["`**Source view**
Selectable Markdown`"]
    Share["`**Send to Agent**
Reviewed summary`"]
  end
  Server <--> Board
  Server --> Source
  Board --> Share
```

- Viewers with **Read** access see a **Read-only** badge and can browse lanes, follow board links and view **Source**, while editing controls stay disabled. If **Use** access is revoked while a draft is open, saving switches the pane to **Read-only** without discarding your draft so you can still copy it from **Source**, confirm **Revert** to discard local edits, or choose **Reload disk** after access is restored.
- Failed saves and failed disk reloads report the error and keep your unsaved draft (and any conflict notice) in place.
- If the file changed on disk after you opened it, **Save** stops without replacing the newer file and shows a conflict alert; **Reload disk** asks for confirmation before discarding local edits. External processes have no kernel-level compare-and-swap between the server’s check and write.
- **Send to Agent** previews the saved path, revision, counts and optional selected card summary and ID. It refuses to send if the saved revision or your access changed. It does not share draft text.

## Work together

People who have the same board open in a session see each other’s pointers and which saved item a form is editing. Choose a viewer’s name to follow their focus or pointer. Scrolling or clicking on the board stops following, as does pressing Tab in the editor. Agent guidance can highlight items and add short callouts without changing the file. **Dismiss guidance** hides the current guidance in your tab; a new guide can still appear.

A clean pane reloads changed files in place. If you have an open form or a local draft, Kanban keeps it and shows the conflict instead. If the exact saved revision comes back, the conflict clears without discarding the draft. If the file disappears or can no longer be checked, editing pauses until Kanban can verify the file again. When a board is unavailable or read-only, **Revert** asks before discarding local work. **Activity** lists recent saves and disk updates with affected lanes and cards where they can be identified. Choose **Locate** next to a change in the current revision to see it on the board. Activity is bounded and stays in the active session; it is not an audit log. File changes made outside that session’s Kanban controls have no attributed author.

Kanban shows where a saved agent change landed. It does not show the steps of an in-progress batch. Callouts locate their item when selected; they do not have pinned connectors. **Revert** resets the local draft, not individual saved edits.

Agents can open, close, read and guide boards in the session’s folders with Work on the machine and the relevant tool switch on. To let them save, open **Settings → Agent tools → Kanban** in the session, make a local override, leave **Change board** on and use **Share** to grant **File editor** to the session’s agents. An ordinary **Editor** role or Work alone does not grant writes. See `rcarmo.kanban:agent-guide` in Docs for the revision-checked batch API.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.kanban
```
