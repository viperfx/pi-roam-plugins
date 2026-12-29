# Credits

## Work included here

Nothing is vendored from another project yet. When a plugin in [`plugins/`](plugins) is a changed copy of someone
else's work, it is listed here with the original, the author and the licence, and the folder carries that `LICENSE`.

| What | Where | From | Licence |
| --- | --- | --- | --- |
| rcarmo suite (whole repo) | [`vendor/rcarmo`](vendor/rcarmo), enabled plugins linked into [`plugins/`](plugins) | git subtree of [rcarmo/pi-roam-plugins](https://github.com/rcarmo/pi-roam-plugins) by Rui Carmo, pinned to `f75585c0` | MIT ([`vendor/rcarmo/LICENSE`](vendor/rcarmo/LICENSE)) |
| jal-co suite (whole repo) | [`vendor/jalco`](vendor/jalco), enabled plugins linked into [`plugins/`](plugins) | git subtree of [jal-co/pi-roam-stuff](https://github.com/jal-co/pi-roam-stuff) by jal-co, pinned to `dc007ca` | MIT ([`vendor/jalco/LICENSE`](vendor/jalco/LICENSE), and per-plugin `LICENSE` files) |
|  └ Roam Secrets' origin | [`vendor/jalco/plugins/roam-secrets`](vendor/jalco/plugins/roam-secrets) | jal-co's change of [haytham818/pi-roam-plugins](https://github.com/haytham818/pi-roam-plugins) by haytham | MIT |
| Projects (whole repo, patched) | [`vendor/benv`](vendor/benv), linked as [`plugins/benv-projects`](plugins/benv-projects) | git subtree of [benvinegar/pi-roam-projects](https://github.com/benvinegar/pi-roam-projects) by Ben Vinegar, pinned to `69a551aa` (0.8.0); local patch to `src/rail.tsx` hides a promoted project's parent folder from the tree | MIT (`vendor/benv/LICENSE`) |

## Also running, not included

I run these from their own repositories, unmodified; no code of them is in this one. See [`README.md`](README.md) for
the links.

- **Threads** by Dan Bachelder
- **Automation** by Mario Zechner
- **Bots** by Ty Richards
- **Home Screen sign-in** by Brian Scott

Pi Roam is [Earendil](https://earendil.com)'s. This isn't an official project of theirs, nor of anyone named here.
