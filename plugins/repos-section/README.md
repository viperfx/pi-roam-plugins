# Repositories

A Pi Roam plugin (`viperfx.repos`) that adds a collapsible **Repositories** section to the coding app's sidebar.

It lists every coding-project workspace (kind `pi.coding.project`) that sits directly under the rail root, each drawn
with the sidebar's own row (its link, status and right-click menu), and hides those same folders from the tree below so
each repository appears only once — in the Repositories section.

## How it works

- **Listing.** The section reads the rail root's level through the rail model's `model.source.useLevel(root,
  model.rootPath)` (from `@earendil-works/pi-roam/v1/web/coding`) and filters `model.level(level.value).places` down to
  the rows whose `workspaceKind` is `pi.coding.project`. Each is rendered with `RailRowView` so it behaves like any
  other rail row.
- **Hiding from the tree.** A headless element adopts a stylesheet that injects
  `[data-coding-places] [data-coding-item="<id>"]{display:none}` for each listed workspace id, cleaned up on unmount.
  If a future Pi Roam changes those markers the repository simply shows in both places again; nothing else breaks.
- **Fold.** The section header is a fold control (a chevron + the label). Its open state is kept per person on this
  device in a stored page slot (`usePageSlot` from `@earendil-works/pi-roam/v1/web`), keyed by the rail root workspace
  id and defaulting to open, so it sticks across reloads — the same mechanism the coding app's rail folds use.

## Known limitations (possible v2)

- It lists **all** coding projects under the root, including any already promoted to a benv **Projects** entry. Such a
  project then appears both in the Projects section and here. A future version could exclude the ones the reader has
  marked as projects.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```
