# Repositories

A Pi Roam plugin (`viperfx.repos`) that adds two collapsible sections to the coding app's sidebar: **Repositories** and
**Grids**.

The **Repositories** section lists every coding-project workspace (kind `pi.coding.project`) that sits directly under
the rail root, each drawn with the sidebar's own row (its link, status and right-click menu), and hides those same
folders from the tree below so each repository appears only once — in the Repositories section.

The **Grids** section lists every [Kurowire](https://github.com/pasevin/kurowire) grid (thing kind
`pasevin.kurowire.grid`) anywhere below the rail root. Grids live nested under project folders, which the Repositories
section (and the Projects section's equivalent patch) hide from the tree with `display:none` — and that hide cascades
to the grids under them, so without this section they are unreachable. The Grids section draws its own rows, so the
tree's hiding never reaches them.

## How it works

- **Repositories listing.** The section reads the rail root's level through the rail model's
  `model.source.useLevel(root, model.rootPath)` (from `@earendil-works/pi-roam/v1/web/coding`) and filters
  `model.level(level.value).places` down to the rows whose `workspaceKind` is `pi.coding.project`. Each is rendered
  with `RailRowView` so it behaves like any other rail row.
- **Grids listing.** Grids are *things*, not workspaces, and live nested at any depth below the root, so they can't be
  read level by level. The plugin registers a `below` Selection over the `pasevin.kurowire.grid` thing kind (a server
  facet calling `serveSelections`, the same primitive benv.projects uses for a project's sessions), and the section
  reads it with `useSelection(GridsBelow, { workspace: root, screen: CodingApp })`. Each Selection row is turned into a
  thing `RailRow` (`src/grids.ts`) and drawn with `RailRowView`, so it gets Kurowire's grid icon and a link that opens
  the grid. The section sits at rail order 15 (above Repositories at 25 and the tree at 50, below Pinned at 10). With
  Kurowire not installed the kind has no things and the section draws nothing.
- **Hiding from the tree.** A headless element adopts a stylesheet that injects
  `[data-coding-places] [data-coding-item="<id>"]{display:none}` for each listed workspace id, cleaned up on unmount.
  If a future Pi Roam changes those markers the repository simply shows in both places again; nothing else breaks.
- **Fold.** Each section header is a fold control (a chevron + the label). Its open state is kept per person on this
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
