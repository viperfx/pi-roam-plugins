# Changelog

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
