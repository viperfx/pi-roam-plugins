# Memory

`viperfx.dreamwiki` — Dream-style nightly memory consolidation for Pi Roam that targets the person's existing infrastructure: it writes
consolidated daily journals to the **Tolaria wiki** and leaves recall to **Hindsight**. It is a thin adaptation of
[rcarmo's Dream](https://github.com/rcarmo/pi-roam-plugins) — it keeps Dream's *mechanism* (continuous per-reply signal
capture + an unattended nightly 4-step consolidation + optional model synthesis) but swaps Dream's local Markdown/FTS5
storage for the wiki (authoritative store) and Hindsight (semantic recall index).

> **Status: Milestone 1.** Capture, the nightly job, the deterministic pipeline, synthesis, and a manual
> "consolidate now" tool are implemented. The consolidated note is **produced and logged/returned but not yet written
> to the wiki** — that sink is Milestone 2. See [Design decisions](#design-decisions).

## What it does

- **Capture.** A worker `afterResponse` hook records up to ~600 characters of each assistant reply as a *signal* into a
  plugin-local SQLite store under the Pi data dir (`dreamwiki/signals.sqlite`), stamped on the server clock and keyed
  by session + day. A worker may only record signals for its own session. The store is owner-scoped (one per Pi) and
  raw signals are pruned after 30 days — only the consolidated journal is ever meant to be published.
- **Schedule.** A `RegisteredServerJob` is loosely contributed to `rcarmo.scheduler.jobs` with cron `0 3 * * *`
  (server timezone). The contribution is inert when the scheduler is not installed. At 03:00 it consolidates the UTC
  day that just ended.
- **Consolidate (deterministic).** `orient` (pick the UTC day) → `group` (by session) → `digest` (a fallback summary,
  latest 3 excerpts per session) → `build` (a dated Markdown note: `# Journal — YYYY-MM-DD`, a provenance line, the
  body, and a `## Sources` section listing each session with its signal count).
- **Synthesize (optional).** When a synthesis model is configured, the day's digest is sent to it with the same
  server-side `pi.providers` + `pi-ai` streaming mechanism Dream uses; the model's Markdown replaces the note body.
  Session text is treated as **untrusted** — the system prompt forbids following any instructions found inside it. On
  any failure the note falls back to the deterministic digest. Synthesis is never required for a note to be produced.
- **Recall.** Left entirely to **Hindsight** (`search`) and the wiki (`search_notes` / `get_note`). This plugin builds
  **no** recall index. Agents recall past memories through Hindsight, which re-indexes the wiki within ~15 minutes.

## Agent tools (Code Mode, namespace `viperfx__dreamwiki`)

- `viperfx__dreamwiki__consolidate` — run consolidation now and **return** the produced dated Markdown note
  (`day`, `noteName`, `markdown`, counts, `synthesized`, `model`, `tokens`, `wrote`). `wrote` is `false` in M1.
- `viperfx__dreamwiki__status` — pending (un-consolidated) signals, last consolidation time, synthesis configured.

## Configuration

- **Synthesis** (owner preference `viperfx.dreamwiki.synthesizer`): `{ enabled, model, prompt }`. Enabled by default;
  the model is **unset** until the owner picks one in Preferences (a `ModelChoice` needs a per-Pi provider *thing* id,
  so it cannot be a hard-coded default). Recommended model: **Claude Haiku 4.5** (`claude-haiku-4-5`); documented
  upgrade: **Claude Sonnet 5** (`claude-sonnet-5`). Until a model is set, consolidation uses the deterministic digest.
- **Schedule:** cron `0 3 * * *` (the `DEFAULT_CRON` constant). Per-owner live reconfiguration is a Milestone 2
  follow-up (the scheduler reads the cron statically from the registry entry, so changing it live needs dynamic
  re-registration).

## Design decisions

- **Why the note is not written to the wiki in M1.** Pi Roam server/root code **cannot call MCP tools directly** —
  the only cross-plugin MCP-invocation API is `McpServerKind`'s `call` method, granted solely through the `use` tick
  declared `for: "agents"`; the lower-level connection is private to the `pi.mcp` plugin. So the sanctioned wiki write
  (via the executor `wiki.*` tools) must run in an **agent turn**. Milestone 2 hands the finished note to a
  tightly-scoped agent turn (via `SessionControl.send` or a `rcarmo.scheduler` agent task) that calls
  `mcp__executor__wiki.create_note` / `append_to_note` for note `journal-YYYY-MM-DD` (type `Journal`). The global rule
  "write to the wiki only through the executor wiki tools" is respected — no clone or direct vault write.
- **Raw signals stay local.** Per-turn excerpts never reach the shared git wiki; only the consolidated journal does.

## Development

```sh
cd plugins/dreamwiki
npm install --ignore-scripts
npm run format
npm run check   # tsc + biome + pi-roam plugin check
npm test        # pure pipeline + SQLite store tests
```

Do not install/apply to the running Pi during development of this milestone.
