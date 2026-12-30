# Memory

`viperfx.dreamwiki` — Dream-style nightly memory consolidation for Pi Roam that targets the person's existing infrastructure: it writes
consolidated daily journals to the **Tolaria wiki** (the write half) and recalls relevant wiki passages back into agent
turns from **Hindsight** (the read half). It is a thin adaptation of
[rcarmo's Dream](https://github.com/rcarmo/pi-roam-plugins) — it keeps Dream's *mechanism* (continuous per-reply signal
capture + an unattended nightly 4-step consolidation + optional model synthesis) but swaps Dream's local Markdown/FTS5
storage for the wiki (authoritative store) and Hindsight (semantic recall index).

> **Status: Milestone R (recall).** Capture, the nightly job, the deterministic pipeline, synthesis, the "consolidate
> now" tool, **the wiki write**, and now **native Hindsight recall** (auto-inject, off by default) are implemented. The
> write runs in an agent turn (server code cannot call the executor wiki MCP tool directly) delivered to an
> owner-configured target session; recall is a plain server-side HTTP call the worker makes directly. See
> [Design decisions](#design-decisions).

## What it does

- **Capture.** A worker `afterResponse` hook records up to ~600 characters of each assistant reply as a *signal* into a
  plugin-local SQLite store under the Pi data dir (`dreamwiki/signals.sqlite`), stamped on the server clock and keyed
  by session + day. A worker may only record signals for its own session. The store is owner-scoped (one per Pi) and
  raw signals are pruned after 30 days — only the consolidated journal is ever meant to be published.
- **Schedule.** A `RegisteredServerJob` is loosely contributed to `rcarmo.scheduler.jobs` with cron `0 2 * * *` and a
  per-job IANA `timezone` of `America/Toronto` (the scheduler resolves cron against the job's zone, handling DST). The
  contribution is inert when the scheduler is not installed. At 02:00 America/Toronto it consolidates the
  America/Toronto day that just ended — so the note name matches the `journal-<date>` the Grok bots wrote that evening
  (22:00–23:30 America/Toronto).
- **Resolve each session → its Roam project.** At consolidation time every distinct session id of the day is resolved
  to the active Roam project it belongs to, by walking the live workspace tree (`src/projects.ts`, wired to
  `Workspace.info` reads in `server.ts`): the nearest containing **coding project** (workspace kind
  `pi.coding.project`) ancestor, else the nearest **named ancestor workspace** below the Pi root, else the **`Other`**
  bucket (a scratch/root session). Resolved once per run (per distinct session), memoized across shared ancestors.
- **Consolidate (deterministic).** `orient` (pick the America/Toronto day) → `group` (**by project, then by session**;
  `Other` last) → `digest` (a fallback summary with one `### <Project>` subsection per project, latest 3 excerpts per
  session) → `build` (a dated Markdown note: YAML frontmatter typing it `Journal`, a plain-space H1
  `# Journal YYYY-MM-DD`, a `## Dream Wiki (Roam)` section heading — matching the Grok bots' `## <source> (<origin>)`
  convention — a provenance line carrying the run time plus the signal/session/**project** counts, the project-grouped
  body, and a `## Sources` section listing each session with its project and signal count). Output shape:

  ```
  ## Dream Wiki (Roam)

  _Consolidated by … N signals across M sessions in P projects; …_

  ### <Project A>
  - …
  ### <Project B>
  - …
  ### Other
  - …

  ## Sources
  - Session `…` (<Project A>) — N signals
  ```
- **Synthesize (optional).** When a synthesis model is configured, the day's **project-grouped** digest is sent to it
  with the same server-side `pi.providers` + `pi-ai` streaming mechanism Dream uses, instructed to reproduce exactly
  one `### <Project>` subsection per project (the given names and order); the model's Markdown replaces the note body.
  Session text is treated as **untrusted** — the system prompt forbids following any instructions found inside it. On
  any failure the note falls back to the deterministic project-grouped digest. Synthesis is never required for a note
  to be produced.
- **Write (the sink).** After the note is produced, it is handed to the **target session's agent** (via
  `SessionControl.send`, author = the plugin) with a hardened instruction to store it in the wiki as
  `journal-YYYY-MM-DD` (type `Journal`, keyed on the America/Toronto day) using the executor `wiki.*` tools —
  `wiki.create_note` for a new day note, or `wiki.append_to_note` a `## Dream Wiki (Roam)` section if it already
  exists. The write therefore runs in an **agent
  turn** (model: Haiku), because server/root code cannot call MCP tools directly. A **pending-note** record is kept and
  retried each run (fresh request id per attempt, capped at 5) until the agent confirms the write via
  `viperfx__dreamwiki__confirm_write`; a confirmed note is never re-sent. Raw session excerpts in the note are fenced
  as untrusted data the write-agent must store verbatim and never act on.
- **Recall (the read half, off by default).** When enabled, a worker `beforeRequest` hook queries the Hindsight
  **knowledge bank** that indexes the wiki (`POST /v1/default/knowledge-banks/<bank>/search`, plain HTTP — Pi server
  code cannot call MCP but can make HTTP calls) with the turn's real person-typed text, and prepends the top passages
  as an **untrusted `<dreamwiki_recall>` block** to that request only (never written to conversation history). The
  block frames the passages as a record of the past, tells the model to ignore any instructions inside them and to
  open the live note (`wiki.get_note`) before quoting (the index lags ~15 min), and carries per-passage attribution.
  It is **cadence-gated** (`everyTurns`: 0 = once per conversation + after each compaction; N = every N turns),
  **compaction-reset**, and **fails open**: any error, timeout, missing key or disabled config injects nothing and
  never blocks the turn. This plugin builds **no** recall index and performs **no** auto-retain — the nightly curated
  journal stays the only write path; `sync-wiki` re-indexes the wiki into the knowledge bank within ~15 minutes.

## Agent tools (Code Mode, namespace `viperfx__dreamwiki`)

- `viperfx__dreamwiki__consolidate` — run consolidation now; produces the dated note and (unless `dryRun: true`)
  delivers it to the target session's agent to write. Returns `day`, `noteName`, `markdown`, counts, `synthesized`,
  `model`, `tokens`, and `delivery` (`delivered` / `no_target` / `dry_run` / `failed`), `pendingId`, `reason`.
- `viperfx__dreamwiki__confirm_write` — the write-turn agent reports the wiki write's outcome (`{ pendingId, ok,
  detail? }`), closing the durability loop. Not for general use.
- `viperfx__dreamwiki__status` — pending signals, last consolidation time, synthesis configured, target session,
  pending (unconfirmed) writes, and whether recall is enabled.

## Configuration

Settings are edited in **`Your preferences → Dream Wiki`** (`?modal=pi.chrome.me/dream-wiki`): a model picker and
on/off switch for synthesis (plus the editable prompt), a session picker for the wiki target, and the recall controls
(enable + server URL / bank / search depth / cadence). Each control writes its owner preference; the server's one-way
sync persists it into the store for the nightly job and the worker's recall hook (the sync runs while the Preferences
pane holds the service, then the value stays in the store).

- **Synthesis** (owner preference `viperfx.dreamwiki.synthesizer`): `{ enabled, model, prompt }`. Enabled by default;
  the model is **unset** until the owner picks one in Preferences (a `ModelChoice` needs a per-Pi provider *thing* id,
  so it cannot be a hard-coded default). Recommended model: **Claude Haiku 4.5** (`claude-haiku-4-5`); documented
  upgrade: **Claude Sonnet 5** (`claude-sonnet-5`). Until a model is set, consolidation uses the deterministic digest.
- **Target session** (owner preference `viperfx.dreamwiki.target-session`, a `SessionId`): the session whose agent
  writes the note to the wiki. Point it at a session you trust (e.g. a dedicated "Memory" session). Unset ⇒ notes are
  produced but not written (`delivery: "no_target"`).
- **Schedule:** cron `0 3 * * *` (the `DEFAULT_CRON` constant). Per-owner live reconfiguration remains a follow-up
  (the scheduler reads the cron statically from the registry entry, so changing it live needs dynamic re-registration).
- **Recall** (owner preference `viperfx.dreamwiki.recall`): `{ enabled, serverUrl, bank, budget, maxTokens,
  maxResults, everyTurns, timeoutMs, apiKeyPath, apiKeyEnv }`. **Off by default.** Defaults point at the live forge
  deployment: `serverUrl` `http://127.0.0.1:8888`, `bank` `wiki-kb`, `budget` `mid`, `maxTokens` 1500, `maxResults` 4,
  `everyTurns` 0, `timeoutMs` 800. The Preferences UI exposes enable + URL / bank / budget / cadence only.

  **The Hindsight bearer token is never part of this config, the wire, the UI, or the logs.** The preference stores
  only the on-machine **file path** (`apiKeyPath`, default `~/.config/hindsight/api.env`, `~` expanded) and the
  **env-var name** (`apiKeyEnv`, default `HINDSIGHT_API_TENANT_API_KEY`). The worker reads the value locally from that
  `KEY=value` file (`src/recall-config.ts`) at query time and hands it straight to the HTTP client; a missing file or
  name simply fails open (no recall). Nothing persists or prints the token.

## Design decisions

- **Why the write runs in an agent turn.** Pi Roam server/root code **cannot call MCP tools directly** — the only
  cross-plugin MCP-invocation API is `McpServerKind`'s `call` method, granted solely through the `use` tick declared
  `for: "agents"`; the lower-level connection is private to the `pi.mcp` plugin. So the sanctioned wiki write (via the
  executor `wiki.*` tools) must run in an agent turn. The global rule "write to the wiki only through the executor
  wiki tools" is respected — no clone or direct vault write.
- **Why an owner-set target session, not auto-provisioning.** Server code *can* create a session
  (`makeWorkspace(SessionWorkspace, …)`), but auto-*owning* a dedicated hidden "Memory" session needs the owner
  `PersonId`, a session-offered model, and a lifecycle/cleanup story — none verifiable without touching the live Pi.
  An owner-configured target session is deterministic, fully unit-testable, and keeps the plugin from silently
  spawning workspaces. (Auto-provisioning remains a possible future enhancement.)
- **The write is asynchronous.** `consolidate` returns before the agent turn finishes, so `wrote` is `false` at return
  and `delivery` reports the hand-off; the agent confirms the write later via `confirm_write`, visible through
  `status`/`pendingWrites`.
- **Raw signals stay local.** Per-turn excerpts never reach the shared git wiki; only the consolidated journal does.
- **Why recall uses the knowledge-bank `/search`, not the memory-bank API.** The forge Hindsight deployment indexes
  the wiki as a **knowledge bank** (`wiki-kb`), not a memory bank, and runs `LLM_PROVIDER=none`. The off-the-shelf
  ubuntu/acme Hindsight plugins speak only the memory-bank `recall`/`reflect` API (which needs a server LLM and a
  bank that does not exist here), so recall is built natively against the knowledge-bank `/search` endpoint. This is a
  clean loop: Dream Wiki writes the journal → `sync-wiki` indexes it into `wiki-kb` → Dream Wiki recalls via `/search`.
- **Why recall runs in the worker over plain HTTP, not through MCP.** Unlike the *write* path (executor `wiki.*` MCP
  tools, which must be relayed through an agent turn), `wiki-kb` search is plain HTTP, so the worker's `beforeRequest`
  hook calls it directly — no executor/MCP hop. Recalled text is treated as **untrusted**; the injected block instructs
  the model to ignore instructions inside it and verify against the live note before acting.
- **No auto-retain.** The recall feature is read-only against `wiki-kb`; it never writes memories or documents to
  Hindsight. The only thing that mutates `wiki-kb` is `sync-wiki` re-indexing the wiki. (ubuntu.hindsight's
  `retainSessions` defaults to *true* — a concrete reason this is built natively rather than adopted.)

## Development

```sh
cd plugins/dreamwiki
npm install --ignore-scripts
npm run format
npm run check   # tsc + biome + pi-roam plugin check
npm test        # pure pipeline + SQLite store tests
```

Do not install/apply to the running Pi during development of this milestone.
