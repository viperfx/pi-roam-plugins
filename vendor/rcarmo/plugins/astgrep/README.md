# ast-grep code search

Give session agents structural code search, rule scanning and rewrites with [ast-grep](https://ast-grep.github.io), running on the session's own machine and confined to its working folder. Unlike text search, patterns match syntax: `foo($A)` finds calls to `foo` whatever the argument, in the languages ast-grep supports.

## Choose a Code Mode tool

- **`rcarmo__astgrep__code__search` — find code by shape.** Search with a pattern and meta-variables, optionally limited by language, paths, globs and strictness. Returns bounded matches with file, line, column, matched text and captured meta-variables. Read-only.
- **`rcarmo__astgrep__code__scan` — check rules.** Run one or more inline YAML rules (each with `id`, `language` and `rule`) and get bounded findings with severity and message. A rule `fix` is previewed as a replacement, never applied. Read-only.
- **`rcarmo__astgrep__code__rewrite` — change code by shape.** Replace pattern matches using the captured meta-variables. It defaults to `dryRun: true` and returns a bounded before/after preview per file without writing. Pass `dryRun: false` to apply.

## Before you start

Install a recent ast-grep on the machine the session works on, so `ast-grep` (or `sg`) is on its `PATH`. The plugin never downloads or installs anything: if no binary reports an ast-grep version, the tools say so and stop. Note that some systems ship an unrelated `sg` command; the plugin checks the version output and ignores it.

A person must enable the plugin and grant the agents Work on the session machine. There is no pane or settings page.

## Limits and safety

Paths are workspace-relative; absolute paths, `..`, symbolic links and results outside the working folder are refused. Patterns, rules, paths and globs are passed as command arguments, never through a shell, and a workspace `sgconfig.yml` cannot load native custom-language libraries.

Every run is bounded: at most 500 returned matches, a 30-second timeout and a capped output budget, with truncation reported in the result. Applying a rewrite is refused when the match set was truncated, and is limited to 64 files, 512 replacements and 8 MiB of matched files. Each file is checked against its current bytes before anything is written, then published through a staged sibling file and rename; a file that changed since the scan stops the apply and names any files already written. Rewriting may reset a file's permissions to the machine defaults, so check executable files afterwards.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.astgrep
```
