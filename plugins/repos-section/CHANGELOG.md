## [0.4.0]

### Fixed

- A session (or sub-place) created under a coding-project folder was invisible: the section hid each project's whole
  subtree from the main tree, and listed only the folder row, so anything made under it was lost. Each project row is
  now **expandable** (collapsed by default): opening it shows the sessions and sub-places living directly under it,
  each a normal sidebar row, so nothing under a folder is lost. The folders stay hidden from the main tree.

### Added

- A per-project disclosure, the coding row view's own fold control (its chevron, `aria-expanded` and "Show/Hide what
  is in …" label), over the rail model's open state. Its children are read through the rail model's level API — the
  same rows the coding tree draws — and indented one rail level. A sub-place folds the same way, so the expansion
  recurses as deep as the tree. An open folder with nothing to show, or whose children can't be read, says so in a
  quiet note.

## [0.3.1]

### Fixed

- Removed the large vertical gap above and below the collapsed Repositories fold row. The fold line and the repo rows
  now share one `SideNavigation.List` (as the Automations section does) instead of two sibling lists under
  `SideNavigation.Root`, which had inserted the Root's own gap between them. The section now keeps the same tight
  vertical rhythm as the Automations and Archive fold rows.

## [0.3.0]

### Changed

- The section header is now a quiet fold row matching the coding rail's Archive and badlogic.automation's Automations
  lines — a folder icon on the left, the label in the rows' own weight (no longer a bold section heading), the count of
  repositories, and a caret on the right (› collapsed, ⌄ expanded) — instead of a bold heading with a left chevron.

## [0.2.0]

### Changed

- The section's collapsed/expanded state is now remembered per person across page reloads, kept in a stored page slot
  keyed by the rail root workspace id (defaulting to open) — the same mechanism the coding app's rail folds use.

## [0.1.0]

### Added

- First version: a collapsible "Repositories" section in the coding sidebar that lists every coding-project workspace
  directly under the rail root, each hidden from the tree below so it shows only once.
