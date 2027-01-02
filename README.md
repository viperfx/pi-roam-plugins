# pi-roam-plugins

Plugins I made for [Pi Roam](https://pi.dev/roam), Earendil's app for working with coding agents, plus a list of the
ones I run from other people (unmodified — links and credit below).

Built for my own setup; they change often. Take what is useful; expect rough edges.

## Mine

Plugins in [`plugins/`](plugins) — authored or modified here.

| Plugin | What it does | Original |
| --- | --- | --- |
| [Quote Actions](plugins/quote-actions) | Cite a highlighted passage of an assistant message into the composer | |
| [Memory](plugins/dreamwiki) | Dream-style nightly memory consolidation: captures per-reply session signals and synthesizes a dated Markdown journal for the Tolaria wiki; recall left to Hindsight. Inspired by [rcarmo's Dream](https://github.com/rcarmo/pi-roam-plugins) | |
| [Board](plugins/board) | Delegate a task to an external Grok roster bot from a session and get its result delivered back in-session; native-only (the plugin's own store, a nonce-guarded callback route — no external board), off by default | |
| [Repositories](plugins/repos-section) | Collapsible "Repositories" and "Grids" sections in the coding sidebar: every coding-project workspace under the rail root (hidden from the tree below), plus every Kurowire grid below the root so grids nested under hidden folders stay in reach | |
| [Draw.io](plugins/drawio) | Open and edit Draw.io diagrams in Files; validate/inspect mxGraph XML from Code Mode | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Plan](plugins/plan) | Session Plan checklist side-pane with 3-state agent tools | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [PowerToys](plugins/powertoys) | Timeline previews, model-picker filter, resource meters, session timing, pane and composer tweaks | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Subscriptions](plugins/subscriptions) | Provider subscription, pacing and prepaid-credit meters with a sidebar dock and session pane | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Goals](plugins/goals) | Bounded autonomous session goal-continuation loops with per-goal model overrides, token/turn/time budgets and a 3-strike no-progress breaker; composes with Plan | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Kanban](plugins/kanban) | Edit native Kanban board Things and `.kanban.md` files in a session pane, with revision-checked saves, keyboard navigation and live guidance | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Primitives](plugins/primitives) | Shared buttons, dialogs, menus and tabs other plugins draw with (dependency of the two below) | Vendored from [jal-co](https://github.com/jal-co/pi-roam-stuff) |
| [1Password](plugins/onepassword) | Agents use what's in your 1Password without seeing it — name an item, allow it once, the value goes into the command | Vendored from [jal-co](https://github.com/jal-co/pi-roam-stuff) |
| [Roam Secrets](plugins/roam-secrets) | An agent asks for a password or token in a dialog and uses it without ever seeing it | Vendored from [jal-co](https://github.com/jal-co/pi-roam-stuff) |
| [Projects](plugins/benv-projects) | Orchestrator session that splits work into subagent threads. **Patched** to also hide a promoted project's folder from the tree | Vendored + patched from [benvinegar](https://github.com/benvinegar/pi-roam-projects) |

Vendored suites are **pulled whole** under [`vendor/`](vendor) (git subtree, pinned) and enabled by symlinking the
folders I want into [`plugins/`](plugins) — the symlink is the switch; the rest sit inert.

- [`vendor/rcarmo/`](vendor/rcarmo) — [rcarmo/pi-roam-plugins](https://github.com/rcarmo/pi-roam-plugins) @ `c45fe3d`;
  enabled: drawio, plan, powertoys, subscriptions, scheduler, goals, kanban.
- [`vendor/jalco/`](vendor/jalco) — [jal-co/pi-roam-stuff](https://github.com/jal-co/pi-roam-stuff) @ `dc007ca`;
  enabled: primitives, onepassword, roam-secrets. (1Password and Roam Secrets both require Primitives.)
- [`vendor/benv/`](vendor/benv) — [benvinegar/pi-roam-projects](https://github.com/benvinegar/pi-roam-projects) @ `2cbbdaaf` (0.9.1),
  **locally patched**: `src/rail.tsx` `HiddenInTree` also hides a promoted project's parent folder from the tree.

Enable another with `vendor/add.sh link <suite> plugins/<name>`; update a suite with
`vendor/add.sh pull <suite> <git-url> <ref>`.

## References

- [`docs/plugin-authoring-reference.md`](docs/plugin-authoring-reference.md) — a distilled, agent-usable
  reference for building Pi Roam plugins, drawn from rcarmo's
  [**Pi Roam architecture** book](https://rcarmo.github.io/pi-roam-plugins/book/) (Pi Roam 1.12.0): the
  three-facet model, workspaces/things/roles, commit lines and store discipline, the harness and Code Mode,
  UI extension points, and Part 4's concrete extension blueprints — with a critical review of how the book
  complements the built-in docs, the executor app-authoring skill and our `plugins/board/RUNBOOK.md`.

## Also running (external, unmodified)

Plugins I use as-is from their own repositories. They are **not** copied into this one — install them from the sources
below. If I ever fork one to change it, a copy moves into [`plugins/`](plugins) with its licence and a line in
[`CREDITS.md`](CREDITS.md).

| Plugin | What it does | Source | Author |
| --- | --- | --- | --- |
| Threads | A sidebar that groups sessions into Inbox, Working, Snoozed, Settled and Archived | [@dbachelder/pi-roam-threads](https://www.npmjs.com/package/@dbachelder/pi-roam-threads) (npm) | Dan Bachelder |
| Automation | Timers that wake a session's agent; each run's input is the task, its answer the report | [badlogic/pi-roam-automation](https://github.com/badlogic/pi-roam-automation) | Mario Zechner |
| Bots | Turns the coding sidebar into a roster of bots with avatars, status and a bubble-chat look | [TyRichards/pi-roam-grok-bots](https://github.com/TyRichards/pi-roam-grok-bots) | Ty Richards |
| Home Screen sign-in | Paste a one-time device link on the signed-out screen of a standalone web app | [bscott/pi-device-sign-in](https://github.com/bscott/pi-device-sign-in) | Brian Scott |
| Maui | Colors, typography, controls and surfaces theme; follows Appearance and device scale | [tanishqkancharla/pi-roam-maui](https://github.com/tanishqkancharla/pi-roam-maui) | Tanishq Kancharla |
| Monitor | Watches for agents — follow a command's output or a log, or a GitHub PR, and wake the agent when it changes | [noahsaso/pi-roam-monitor](https://github.com/noahsaso/pi-roam-monitor) | Noah Saso |
| Claude artifacts | Create, update, read and discuss your claude.ai artifacts from Pi through your own Claude Code | [sudomagus/pi-roam-claude-artifacts](https://github.com/sudomagus/pi-roam-claude-artifacts) | sudomagus |
| Kurowire | An infinite grid for your agents — place them, draw who talks to whom, and see the whole project at once | [pasevin/kurowire](https://github.com/pasevin/kurowire) | pasevin |

See each source's README for the current install command.

## Installing (local folder — how I run it)

This repo is one Chord repository (root `package.json` lists `chord.plugins: ["plugins/*"]`). I install the **whole
folder as a single local dir source**: Pi reads it in place and loads every plugin that `plugins/*` resolves to. Because
it's a local dir source (not a `git:`/`npm:` fetch), **symlinks work** and the code stays **live-editable**.

```sh
git clone https://github.com/viperfx/pi-roam-plugins ~/code/pi-roam-plugins
cd ~/code/pi-roam-plugins
./install.sh        # installs vendored workspace deps, then adds this folder as one dir source
```

`plugins/` holds one entry per **enabled** plugin: a real folder (mine) or a symlink into `vendor/` (a vendored one).
**The symlink is the switch** — `ln -s ../vendor/<suite>/plugins/<name> plugins/<name>` to enable, `rm plugins/<name>`
to disable; no symlink, not loaded.

Vendored suites are npm workspaces, so their external deps must be installed locally (gitignored, per machine):
`npm install --omit=dev --ignore-scripts` in `vendor/rcarmo` (and any other vendored suite). `install.sh` does this for
you.

### Note on `git:` install

A one-shot `pi-roam plugin install git:github.com/viperfx/pi-roam-plugins` does **not** work as-is: Pi's git fetch
rejects any symlink in the tree (the `plugins/*` switches, root `CLAUDE.md`, and `vendor/jalco/CLAUDE.md` from the
subtree). Making it git-installable means going symlink-free (explicit `chord.plugins` paths, no `CLAUDE.md` link,
scrubbing vendored symlinks). I run this locally, so I keep the symlinks and the local dir source.

## Licence

MIT, unless a plugin folder carries its own `LICENSE`. Pi Roam is [Earendil](https://earendil.com)'s; this is not an
official project of theirs, nor of anyone named above.
