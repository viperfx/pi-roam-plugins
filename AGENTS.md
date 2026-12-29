# AGENTS.md

This repository holds my own [Pi Roam](https://pi.dev/roam) plugins. One rule above all: **only plugins I author or
modify live here.** Plugins I run unmodified from other people are listed in `README.md` with links and credit, never
copied in.

## Layout

```
package.json      root: "chord": { "plugins": ["plugins/*"] } — lets one git install pick up every plugin
plugins/<name>/   a plugin, or a symlink to one in vendor/ (the glob follows links inside the repo)
vendor/<name>/    a whole upstream repo, vendored by git subtree; its plugins enabled by symlinking into plugins/
README.md         "Mine" table + "Also running (external)" table
CREDITS.md        originals, authors and licences of anything vendored
LICENSE           MIT, unless a plugin folder carries its own
```

## How I install it

The whole repo is installed as **one local dir source** (`pi-roam plugin install /path/to/this/repo`, done by
`install.sh`). Pi reads the folder in place as one Chord repository and loads every plugin `plugins/*` resolves to.
Because it's a dir source, not a `git:`/`npm:` fetch, **symlinks work** and the code is **live-editable**. `plugins/`
holds one entry per enabled plugin: a real folder (mine) or a symlink into `vendor/` (a vendored one). The symlink is
the switch.

`install.sh` first runs `npm install --omit=dev --ignore-scripts` in each `vendor/<suite>` (they're npm workspaces;
`node_modules` is gitignored, so deps install per machine), then adds the dir source and applies.

**Do not rely on `git:` install.** Pi's git fetch rejects any symlink in the tree (the `plugins/*` switches, root
`CLAUDE.md`, `vendor/jalco/CLAUDE.md`), so a one-shot `git:` install fails. Making it git-installable would mean going
symlink-free (explicit `chord.plugins` paths, no `CLAUDE.md` link, scrubbing vendored symlinks) — not worth it for a
local setup.

## Adding a plugin I wrote

1. Create `plugins/<name>/` with `plugin.json` (`name: "viperfx.<name>"`, a `"default"` of `"on"` or `"off"`),
   `package.json`, source and tests.
2. Add a row to the **Mine** table in `README.md`.

## Vendoring from upstream (to pin or modify)

Only when I actually intend to pin or change it. Prefer the **subtree + symlink** model: vendor the whole upstream
repo, enable a subset by symlinking — the symlink is the switch (only linked plugins are discovered; the rest sit
inert in `vendor/`). Discovery follows symlinks whose target stays inside the repository, so the target must live
under `vendor/`, never outside.

```sh
vendor/add.sh add  rcarmo https://github.com/rcarmo/pi-roam-plugins <ref>   # first import (squashed)
vendor/add.sh link rcarmo plugins/office plugins/usage                      # enable specific plugins
vendor/add.sh pull rcarmo https://github.com/rcarmo/pi-roam-plugins <ref>   # later: bring upstream changes in
```

Then: add the upstream to `CREDITS.md` (repo, author, licence, pinned ref; the folder's own `LICENSE` stays in
`vendor/<name>/`), add a row per enabled plugin to the **Mine** table in `README.md` with the original linked, and
drop the upstream from the "Also running (external)" table. If the vendored suite is an npm workspace (or any plugin
in it has external deps), re-run `install.sh` (or `npm install` in `vendor/<name>`) so the new deps are present, then
`pi-roam plugin apply`.

**Single plugin from a monorepo, not the whole repo?** When subtree's whole-repo granularity is too much, copy the one
folder into `plugins/<name>/`, add its upstream `LICENSE` and a `VENDOR.json` (`{ repo, path, ref }`) recording where
it came from, and credit it the same way.

## Per-plugin work

Each plugin builds and tests on its own:

```sh
cd plugins/<name>
npm install --ignore-scripts
npm run format
npm run check
npm test
```

Follow the global rules in `~/.config/pi/AGENTS.md` for machines, commits and reviews.
