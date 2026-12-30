# Changelog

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
