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
