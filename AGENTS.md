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

Because of the root `chord.plugins`, the whole repo installs in one
`pi-roam plugin install git:github.com/viperfx/pi-roam-plugins`. Keep plugins **self-contained within the
repository**: share code through a committed `shared/` folder imported by relative path (`../shared/x.ts`), never a
build or copy step — a `git:` install runs no lifecycle scripts, so a build would break the one-shot flow and force a
clone-and-install-each dance. Give each plugin `"default": "off"` in its `plugin.json` unless it should enable on
install (mine, like `quote-actions`, are `"on"`).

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
drop the upstream from the "Also running (external)" table. The whole repo installs in one `git:` command as before —
symlinks are restored on clone (Linux/macOS).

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
