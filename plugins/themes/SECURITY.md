# Security

## What a theme can and cannot do

A theme Thing stores colour tokens only. Every value is schema-validated as `#rrggbb`; syntax and terminal maps use fixed role vocabularies; unknown keys are refused by the schema and dropped with a report on import. There is no raw CSS, font, image, gradient or `url()`/`var()`/`expression()` surface: derivation from tokens to `--semantic-color-*` properties is the only path to the page, and the payload corpus in `test/theme-things.test.ts` covers injection attempts, prototype-pollution keys and oversized imports (64 KiB cap). Import never auto-activates.

## Who may do what

- Make: Editor of the place, people and session agents alike. A made or imported theme is forced inactive.
- Read (`theme` state): Viewer and above, people and session agents alike. Appearance is public to everyone present in the folder, so the theme applies to them; the editor still requires Configure.
- Catalogue (`summary`: mode/active, plus the list row's name): Viewer and above, agents included. Built-in palette colour values are public catalogue data, readable by agents through `rcarmo__themes__catalog__read`.
- Configure (save, activate/deactivate): Editor and above, people and session agents alike, under their own role at the theme's home (an ancestor folder theme needs the role there or an elevation; nothing bypasses the role checks). The server checks Configure at the theme’s actual home. Switching also requires Configure on the previously selected theme if it still lives there. A failed selection transaction leaves the previous choice intact.
- Personal escape hatch: **Always use my palette** ignores folder themes for that person only.

## Stored identity and upgrades

Plugin `rcarmo.themes`, kind `theme` (`rcarmo.themes.theme`), the `state` thing value, preference names (`palette`, `tint`, `striped-tables`, `ignore-folder-themes`) and the version-1 theme state shape are keys in stored rows. Renaming any of them orphans existing themes instead of moving them. State is versioned from v1 with explicit-reconstruction migration: unknown fields are dropped, malformed or newer data fails closed, saves copy the whole state and are revision-fenced. Base palettes are copy-on-duplicate, so catalogue changes in a plugin upgrade never mutate stored themes.

The v3 Thing contract changes only who may hold Read/Configure and make (agents join people under the same rungs); the v2 contract changed only `setActive`. The editor sends the displayed home folder as `expectedHome` for both activation and deactivation. The server rejects a mismatch before queuing the switch. Requests without that field, including v1 requests, can only change a theme local to the workspace where the caller holds it. To switch an inherited theme in an older editor, open it in its home folder.

The server stores one selected Thing ID per folder in the private `selections` document. A choice applies only while the Thing lives there. The same transaction records revision increments for both affected themes. The public `active` field comes from the selection, never from saved or imported colours. The server checks live placement and permissions again at the selection commit. Pi stores moves and role changes separately, so these checks cannot lock an overlapping host transaction.

Only people testing unmerged builds of PR #440 need to reselect themes once. Their v1 colour values remain available. Released personal palettes and tints do not need a migration.

The browser remembered-colours cache is versioned (v2: personal palette plus per-folder entries), strictly validated against fixed token/value vocabularies, and capped; stale, oversized or newer entries fall back to the personal palette, never to another folder's colours.
