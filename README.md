# pi-roam-plugins

Plugins I made for [Pi Roam](https://pi.dev/roam), Earendil's app for working with coding agents, plus a list of the
ones I run from other people (unmodified — links and credit below).

Built for my own setup; they change often. Take what is useful; expect rough edges.

## Mine

Plugins in [`plugins/`](plugins) — authored or modified here.

| Plugin | What it does | Original |
| --- | --- | --- |
| [Quote Actions](plugins/quote-actions) | Cite a highlighted passage of an assistant message into the composer | |
| [Draw.io](plugins/drawio) | Open and edit Draw.io diagrams in Files; validate/inspect mxGraph XML from Code Mode | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Plan](plugins/plan) | Session Plan checklist side-pane with 3-state agent tools | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [PowerToys](plugins/powertoys) | Timeline previews, model-picker filter, resource meters, session timing, pane and composer tweaks | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Subscriptions](plugins/subscriptions) | Provider subscription, pacing and prepaid-credit meters with a sidebar dock and session pane | Vendored from [rcarmo](https://github.com/rcarmo/pi-roam-plugins) |
| [Primitives](plugins/primitives) | Shared buttons, dialogs, menus and tabs other plugins draw with (dependency of the two below) | Vendored from [jal-co](https://github.com/jal-co/pi-roam-stuff) |
| [1Password](plugins/onepassword) | Agents use what's in your 1Password without seeing it — name an item, allow it once, the value goes into the command | Vendored from [jal-co](https://github.com/jal-co/pi-roam-stuff) |
| [Roam Secrets](plugins/roam-secrets) | An agent asks for a password or token in a dialog and uses it without ever seeing it | Vendored from [jal-co](https://github.com/jal-co/pi-roam-stuff) |

Vendored suites are **pulled whole** under [`vendor/`](vendor) (git subtree, pinned) and enabled by symlinking the
folders I want into [`plugins/`](plugins) — the symlink is the switch; the rest sit inert.

- [`vendor/rcarmo/`](vendor/rcarmo) — [rcarmo/pi-roam-plugins](https://github.com/rcarmo/pi-roam-plugins) @ `4631b7d`;
  enabled: drawio, plan, powertoys, subscriptions.
- [`vendor/jalco/`](vendor/jalco) — [jal-co/pi-roam-stuff](https://github.com/jal-co/pi-roam-stuff) @ `dc007ca`;
  enabled: primitives, onepassword, roam-secrets. (1Password and Roam Secrets both require Primitives.)

Enable another with `vendor/add.sh link <suite> plugins/<name>`; update a suite with
`vendor/add.sh pull <suite> <git-url> <ref>`.

## Also running (external, unmodified)

Plugins I use as-is from their own repositories. They are **not** copied into this one — install them from the sources
below. If I ever fork one to change it, a copy moves into [`plugins/`](plugins) with its licence and a line in
[`CREDITS.md`](CREDITS.md).

| Plugin | What it does | Source | Author |
| --- | --- | --- | --- |
| Threads | A sidebar that groups sessions into Inbox, Working, Snoozed, Settled and Archived | [@dbachelder/pi-roam-threads](https://www.npmjs.com/package/@dbachelder/pi-roam-threads) (npm) | Dan Bachelder |
| Automation | Timers that wake a session's agent; each run's input is the task, its answer the report | [badlogic/pi-roam-automation](https://github.com/badlogic/pi-roam-automation) | Mario Zechner |
| Projects | An orchestrator session splits work into subagent threads, listed in a panel beside it | [benvinegar/pi-roam-projects](https://github.com/benvinegar/pi-roam-projects) | Ben Vinegar |
| Bots | Turns the coding sidebar into a roster of bots with avatars, status and a bubble-chat look | [TyRichards/pi-roam-grok-bots](https://github.com/TyRichards/pi-roam-grok-bots) | Ty Richards |
| Home Screen sign-in | Paste a one-time device link on the signed-out screen of a standalone web app | [bscott/pi-device-sign-in](https://github.com/bscott/pi-device-sign-in) | Brian Scott |

See each source's README for the current install command.

## Installing mine

This repository declares its plugins in the root `package.json` (`chord.plugins`), so **one** install picks up every
plugin in [`plugins/`](plugins) at once. Each plugin ships `"default": "off"` unless noted, so nothing is enabled
automatically — turn on the ones you want from the Plugins page.

```sh
pi-roam plugin install git:github.com/viperfx/pi-roam-plugins
# then enable the plugins you want from the Plugins page
```

To pin a version, add a tag or commit: `git:github.com/viperfx/pi-roam-plugins@v1.0.0`.

Hacking on a plugin locally instead? Clone and install specific folders as dir sources with the helper:

```sh
git clone https://github.com/viperfx/pi-roam-plugins
cd pi-roam-plugins
./install.sh quote-actions        # one or more plugin folder names
```

## Licence

MIT, unless a plugin folder carries its own `LICENSE`. Pi Roam is [Earendil](https://earendil.com)'s; this is not an
official project of theirs, nor of anyone named above.
