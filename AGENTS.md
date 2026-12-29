# AGENTS.md

This repository holds my own [Pi Roam](https://pi.dev/roam) plugins. One rule above all: **only plugins I author or
modify live here.** Plugins I run unmodified from other people are listed in `README.md` with links and credit, never
copied in.

## Layout

```
plugins/<name>/   one self-contained plugin (plugin.json, package.json, source, tests)
README.md         "Mine" table + "Also running (external)" table
CREDITS.md        originals, authors and licences of anything vendored
LICENSE           MIT, unless a plugin folder carries its own
```

## Adding a plugin I wrote

1. Create `plugins/<name>/` with `plugin.json` (`name: "viperfx.<name>"`), `package.json`, source and tests.
2. Add a row to the **Mine** table in `README.md`.

## Vendoring a plugin I'm forking to modify

Only when I actually intend to change it:

1. Copy the source into `plugins/<name>/`.
2. Add its upstream `LICENSE` to the folder.
3. Add a row to `CREDITS.md` (original repo, author, licence) and to the **Mine** table in `README.md`, with the
   original linked in the "Original" column.
4. Move it out of the "Also running (external)" table in `README.md`.
5. Re-point Pi Roam at the local copy (`pi-roam plugin install "$PWD/plugins/<name>"`).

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
