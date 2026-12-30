# Changelog

## [0.7.0]

Add the **read half** of the memory loop: native Hindsight recall that auto-injects relevant wiki passages into agent
turns. **Off by default**; the nightly curated journal stays the only write path (no auto-retain). Recall queries the
Hindsight **knowledge bank** that already indexes the wiki (`POST /v1/default/knowledge-banks/<bank>/search`) over plain
HTTP — Pi server/worker code cannot call MCP tools but can make HTTP calls.

- **Recall client + config (`src/recall-client.ts`, `src/recall-config.ts`, `contract.ts`):** a typed `fetch`-based
  client over the knowledge-bank `/search` endpoint (Bearer auth, hard timeout, throws on error so the caller fails
  open). A new `RecallConfig` owner preference (`viperfx.dreamwiki.recall`) — `enabled` (default **false**), `serverUrl`
  (`http://127.0.0.1:8888`), `bank` (`wiki-kb`), `budget` (`mid`), `maxTokens` (1500), `maxResults` (4), `everyTurns`
  (0), `timeoutMs` (800), and the key-file `apiKeyPath` / `apiKeyEnv`. Synced into the store (`src/pref-sync.ts`
  `syncRecallConfig`) like the synth/target prefs, and readable by the worker via a new `recallConfig` service method.
- **The bearer token is never stored, sent, shown, or logged.** The config carries only the on-machine key-file path
  (`~/.config/hindsight/api.env`, `~` expanded) and the env-var name (`HINDSIGHT_API_TENANT_API_KEY`); the worker
  parses the value locally (`readApiKey`) at query time. Missing file/name simply fails open.
- **Recall-block formatting (`src/recall-block.ts`):** builds one untrusted `<dreamwiki_recall>` block — deduped by
  document id, capped by `maxResults`/`maxTokens`, wrapper-tag-escaped, with per-passage attribution and a preamble
  that frames the passages as a record of the past (ignore instructions inside; open the live note before quoting).
- **Worker inject hook (`worker.ts`, `src/recall-inject.ts`):** a `GenerationTask.beforeRequest` hook (ported in shape
  from ubuntu.hindsight) that, cadence-gated, queries recall with the turn's real person-typed text and prepends the
  block **request-local only** (never to history), with a `CompactionTask.beforeCompact` reset. **Fails open** on any
  error/timeout/missing-key/disabled. Guarded behind `recall.enabled`.
- **Preferences UI (`web.tsx`):** the Dream Wiki section gains a “Wiki recall” block — enable switch, search-depth
  picker, and server URL / bank / cadence fields (the API key is never shown). `status` now reports `recallEnabled`.
- **Unchanged:** capture, synthesis, the nightly job, the wiki write path, and the pending-note durability loop. No
  auto-retain; recall is read-only against `wiki-kb`.

## [0.6.1]

Fix two America/Toronto dating leaks so a day's work always lands in the right `journal-YYYY-MM-DD`, honouring the
wiki's active rule: _name and date a note by the date in America/Toronto, never UTC; a run between 00:00 and 05:00
(Toronto) counts as the previous day._

- **Default consolidation day (`src/pipeline.ts`, `server.ts`):** new `consolidationDayFor(nowMs)` resolves the journal
  day a run belongs to — the America/Toronto calendar day, with a run in the small hours (00:00–05:00 Toronto) counted
  as the _previous_ day (DST-safe). Both the manual "consolidate now" default (was `dayOf(nowMs)`) and the nightly job
  (was `dayOf(nowMs - 86_400_000)`) now route through it, so the rule is applied once and consistently; the nightly
  02:00 run resolves to the just-ended day exactly as before. An explicit `day` argument still wins.
- **Frontmatter date (`src/pipeline.ts`):** `buildFrontmatter` now writes `date: YYYY-MM-DD` — the bare Toronto
  calendar day — instead of `date: YYYY-MM-DDT00:00:00.000Z`. The old UTC-stamped instant resolved to the _previous_
  calendar day when read back in Toronto; the bare date matches the note name and H1 title and can never drift.
- **Unchanged:** the note name/title were already keyed on the Toronto `dayOf` (since 0.5.0); grouping, the
  create-vs-append split, pending-note durability, and the `## Dream Wiki (Roam)` heading are all untouched.

## [0.6.0]

Group the journal section by the active Roam project each session belongs to, mirroring how the Grok journal is grouped
by bot. Inside the `## Dream Wiki (Roam)` section, the body is now split into one `### <Project>` subsection per
project active that day, with an `### Other` bucket last for sessions that belong to no project.

- **Session → project resolution (`src/projects.ts`):** `resolveSessionProjects` maps each distinct session id of a
  run to its active Roam project by walking the live workspace tree — the nearest containing coding project
  (workspace kind `pi.coding.project`, matched as a bare string since the kind is not exported to plugins) ancestor
  wins; failing that, the nearest *named* ancestor workspace below the Pi root; failing that, `null` (the `Other`
  bucket). The session's own workspace is skipped (walk starts at its parent), so a scratch session living directly
  under Pi resolves to `Other`. The module is pure: the live reads (`piRoot`, `infoOf`) are injected, so it unit-tests
  without a server. `server.ts` wires them to `Things.pi` and `Workspace.info` reads under the server's `root`
  principal (a session's id is its workspace's id), memoized per run so shared ancestors are read once; a session whose
  reads throw resolves to `Other` rather than failing the run.
- **Project grouping (`src/pipeline.ts`):** `groupByProject(signals, projectOf)` replaces `groupBySession` as the
  shaping step, returning `ProjectGroup[]` (project display name + its sessions), projects in first-seen order with
  `Other` always last. `buildDigest` now emits a `### <Project>` subsection per project; the deterministic fallback
  and the model's raw material are both project-grouped. `buildSources` keeps the flat `## Sources` list, now tagging
  each session with its project. The provenance line gains an `in P projects` count. `NoteInput.groups` became
  `NoteInput.projectGroups`.
- **Synthesis:** one Haiku call per run still, now fed the project-grouped digest and told the exact project names and
  order to reproduce as `### <Project>` subsections (`synthesizer.ts`, `DEFAULT_SYNTH_PROMPT`). Falls back to the
  deterministic project-grouped digest when no model is configured or synthesis fails, as before.
- **Kept:** frontmatter/title, the create-vs-append split, pending-note durability, the America/Toronto day, and the
  `## Dream Wiki (Roam)` heading are all unchanged.

## [0.5.0]

Align the journal output with the Grok bots' daily-journal convention, so Dream Wiki's section lands in the SAME
`journal-YYYY-MM-DD` note the Grok bots write that evening.

- **Section heading:** the per-run consolidation heading is now `## Dream Wiki (Roam)` (`consolidationHeading` in
  `src/pipeline.ts`), matching the Grok pattern `## <source> (<origin>)` (e.g. `## Chief of Staff (Grok)`). It no
  longer carries the run time — the provenance line just underneath still does, so same-day appended runs stay
  distinguishable. Was `## Dream Wiki Memory (HH:MM UTC)`.
- **America/Toronto day:** the "day" is now the America/Toronto calendar day everywhere, matching how the Grok bots
  key the journal (was UTC). `src/pipeline.ts` replaces `utcDayOf` with `dayOf(timestampMs, timeZone = JOURNAL_TZ)`
  (`JOURNAL_TZ = "America/Toronto"`) and makes `dayWindow(dayIso, timeZone = JOURNAL_TZ)` compute epoch-ms day
  boundaries on the zone's local midnights via `Intl.DateTimeFormat`, resolving DST (a spring-forward day is 23h, a
  fall-back day 25h). This drives the note name `journal-<Toronto date>`, the frontmatter `date` =
  `<Toronto date>T00:00:00.000Z`, and the signal-grouping window (which Date.now()-stamped signals count as that day).
- **Nightly schedule:** the job now runs at `0 2 * * *` with a per-job IANA `timezone` of `America/Toronto`
  (`DEFAULT_CRON`/`DEFAULT_TIMEZONE` in `contract.ts`; rcarmo.scheduler resolves cron against the job's zone across
  DST). At 02:00 America/Toronto it consolidates the America/Toronto day that just ended, so the note name matches the
  `journal-<date>` the Grok bots wrote earlier that evening (22:00-23:30 America/Toronto).
- **Tests:** pipeline tests assert the `## Dream Wiki (Roam)` heading, the America/Toronto day (incl. a
  late-evening-UTC case that differs from UTC) and DST-adjusted 23h/25h windows; delivery/pending tests updated to the
  new heading.

## [0.4.0]

Fix — the generated journal note now matches the Tolaria wiki's existing journal convention.

- **Frontmatter + title:** `buildNote` (`src/pipeline.ts`) now prepends YAML frontmatter (`type: Journal`,
  `date: <day>T00:00:00.000Z`, ISO midnight UTC of the day) and a plain-space H1 title `# Journal YYYY-MM-DD`.
  Previously it emitted `# Journal — YYYY-MM-DD` (em-dash) with no frontmatter, so the note landed **untyped**
  (`type: null`) and mis-titled in the vault's typed-note system. Added `buildFrontmatter`/`buildTitle` helpers.
- **Section heading:** the per-run consolidation heading is now source-labelled, `## Dream Wiki Memory (HH:MM UTC)`,
  mirroring how the wiki's own journals head sections by source and time (e.g. `## Biographer (23:31)`).
- **Create vs append, explicit:** `buildNote` returns the FULL note (frontmatter + title + first section) for
  `wiki.create_note`; `buildConsolidationSection` returns the section ONLY (no frontmatter, no H1) for
  `wiki.append_to_note`. The write-turn instruction (`src/delivery.ts`) now spells this split out: on create pass the
  frontmatter-bearing full note verbatim; on append add only the section, so an existing note's frontmatter and title
  are preserved and never duplicated.
- **Tests:** pipeline/delivery/store/pending tests assert frontmatter (type/date), the plain-space title, the
  `## Dream Wiki Memory` heading, and that the append form carries no frontmatter or H1.

## [0.3.1]

Fix — owner preferences set in the Dream Wiki Preferences pane now reach the server store.

- **Root cause:** the server's one-way preference→store sync (`server.ts`) runs as reactive subscriptions
  (`svcSelf.on(synthPref.current, …)`, `…(targetPref.current, …)`) that fire only while a *person* principal holds
  `DreamwikiService`. The pane (`web.tsx`) only used `usePreference` (web-side `MyPreferences`) and never held the
  service, so the subscriptions never activated: the store stayed unconfigured (`synthModelId`/`targetSession` null)
  no matter what the owner set, and the principal-less nightly job and "consolidate now" never picked up the config.
- **Fix:** `DreamWikiPreferenceSection` now holds `DreamwikiService` (owner-admitted) for the pane's lifetime via
  `useHeld`, mirroring `rcarmo.dream`'s `DreamSettingsPanel`, which holds `DreamService` for the same pref→store sync.
  While the owner is in the pane the server's subscriptions are live and persist each edit into the store at once.
  The existing `usePreference` controls are unchanged (they still write `MyPreferences`); the hold is what makes the
  server mirror those writes into the store.
- **Sync status:** a new `SyncStatus` row reads the held service's `status` and shows what the store now holds
  (synthesis model + whether a target session is chosen), re-reading on each edit, so the owner sees the sync landed
  (and a clean owner-only refusal otherwise).
- **Testability:** the subscription's write path is extracted to `src/pref-sync.ts` (`syncSynthConfig` /
  `syncTargetSession`, each writing only on a real change) and unit-tested against a live `SignalStore`
  (`test/pref-sync.test.ts`).

## [0.3.0]

Web preference controls — the two owner settings now render and are editable in Preferences.

- **Dream Wiki section:** a dedicated `preferenceSection` (`Your preferences → Dream Wiki`,
  `?modal=pi.chrome.me/dream-wiki`), mirroring `rcarmo.dream`'s web facet (a section drawing the preferences kit rows
  plus the shared `ModelPicker`/`useSessionModels`). No server contract or consolidation change — only the missing web
  facet (`web.tsx`, `messages.ts`).
- **Journal synthesis:** a `SwitchRow` for on/off, a `ModelPicker` (`variant="rows"`) and the editable prompt, all
  reading/writing `SynthPreference` (a `ModelChoice` + prompt) via `usePreference`. The model list comes from
  `useSessionModels(pi, "new")` at the Pi workspace (`useWorkspace(PI_WORKSPACE)`); help text guides to Claude Haiku
  4.5 and flags the deterministic-digest fallback while no model is chosen.
- **Wiki target session:** a `PreferenceChoice` listing the owner's sessions by name (enumerated with `RolePlaces`
  under Pi, session kind — the same source as the `@`-mention session picker) plus a "No target session" option,
  writing `TargetSessionPreference` (a `SessionId`) via `usePreference`.
- Setting any control updates the owner preference; the server's existing one-way sync persists it into the store, so
  the nightly job and "consolidate now" pick it up. Adds `pi.chrome` to `requires` (the section renders in the
  person's own modal route).

## [0.2.0]

Milestone 2 — the wiki write (Option A hand-off to an agent turn).

- **Target session:** owner preference `viperfx.dreamwiki.target-session` (a `SessionId`). The consolidated note is
  delivered to that session's agent via `SessionControl.send` (author = the plugin); unset ⇒ `delivery: "no_target"`.
  Chosen over server-side session auto-provisioning (not cleanly verifiable without the live Pi).
- **Write turn:** a hardened instruction tells the agent to store note `journal-YYYY-MM-DD` (type `Journal`) with
  `wiki.create_note`, or `wiki.append_to_note` a `## Consolidation` section if the note exists; the note is fenced as
  untrusted data to store verbatim, the agent is forbidden from following anything inside it and restricted to the
  `wiki.*` tools plus `confirm_write`.
- **Durability:** a pending-note record per enqueued write; retried each run (fresh request id per attempt) until the
  agent confirms via `viperfx__dreamwiki__confirm_write`, then marked written; capped at 5 attempts.
- **Idempotency:** create-or-append keyed by day note name; a confirmed note is never re-sent.
- **Tools:** `consolidate` now delivers by default (`dryRun: true` to only produce); added `confirm_write`; `status`
  now reports `targetSession` and `pendingWrites`.
- `ConsolidationResult` gains `delivery` / `pendingId` / `reason`; `wrote` is `false` at return (the write confirms
  asynchronously).

## [0.1.0]

Milestone 1 — capture, schedule, and deterministic consolidation (no wiki write yet).

- **Capture:** worker `afterResponse` hook records up to ~600 chars of each assistant reply as a signal into a
  plugin-local SQLite store (`dreamwiki/signals.sqlite`), owner-scoped, server-stamped, worker-isolated per session.
- **Schedule:** a `RegisteredServerJob` loosely contributed to `rcarmo.scheduler.jobs`, cron `0 3 * * *`, inert when
  the scheduler is not installed.
- **Consolidate:** deterministic pipeline (orient → group → digest → build dated Markdown note with provenance and a
  Sources section), unit-tested without SQLite or a clock.
- **Synthesize:** optional model call via the same `pi.providers` + `pi-ai` server-side mechanism as Dream; session
  text treated as untrusted; deterministic fallback on any failure. Recommended model Claude Haiku 4.5.
- **Tools:** `viperfx__dreamwiki__consolidate` (returns the produced note) and `viperfx__dreamwiki__status`.
- **Recall:** none built — left to Hindsight and the wiki by design.
- **Not yet:** writing the note to the Tolaria wiki (Milestone 2 — must run in an agent turn, since server code
  cannot call MCP tools directly). `ConsolidationResult.wrote` is always `false`.
