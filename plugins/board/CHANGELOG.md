# Changelog

## [0.3.0]

A bot catalog + `list_bots`, so a delegating agent knows each roster bot's purpose and how to task it.

- New tool `list_bots` (no args): returns each known bot's `slug`, `name`, `purpose`, `taskHint`, and `wired` (whether
  its wake webhook is configured). It merges a NON-SECRET catalog file with the bots that have a webhook `.env`: a
  catalog entry shows even when unwired, and a wired bot with no catalog entry shows slug-only. Sorted by slug. No
  secrets are returned (`src/catalog.ts`, pure + injectable).
- Catalog source: `<grokBotDir>/catalog.json` (new **Bot catalog file** override preference, `~` expanded; empty =
  `<bot webhook dir>/catalog.json`). Shape `{ "<slug>": { name, purpose, taskHint } }`, read fresh per call,
  server-side. A missing or invalid file yields an empty catalog (fail-open, never throws). An example is in
  `examples/catalog.example.json`.
- `delegate_to_board`: when a named `bot` is unknown (no catalog entry AND no webhook `.env`), NO task is created and
  the result carries `error` plus `knownBots` so the caller can pick a known slug or call `list_bots`. A
  known-but-unwired bot still posts with `woke:false` (unchanged), and the result now echoes the bot's `taskHint` when
  present. The fail-open wake is unchanged.
- Tool descriptions point agents to call `list_bots` first. `BoardPreference` is v3 (migrated from v1/v2), adding the
  `catalogFile` field.

## [0.2.0]

Wake the target bot automatically on delegate.

- `delegate_to_board` now fires the target `bot`'s per-bot Cursor automation webhook (a plain HTTPS POST doorbell) after
  the task is posted and tracked, so the bot starts without a manual nudge. The result gains a `woke` boolean.
- Webhook URL + routine key are read on the machine, fresh per call, from `<grokBotDir>/<bot>.env` (default dir
  `~/.config/grok-bot`): prefixed `<PREFIX>_WEBHOOK_URL` / `<PREFIX>_ROUTINE_KEY` with plain `WEBHOOK_URL` /
  `ROUTINE_KEY` as a fallback. The secrets are never logged, returned, or stored in a preference (`src/wake.ts`, pure +
  injectable).
- Strictly fail-open: a missing file, missing keys, non-2xx, timeout, or network error never fails or delays the
  delegate (`woke` is then `false`). A path-traversal guard rejects an unsafe bot name.
- New owner preferences (`BoardPreference` v2, migrated from v1): **Wake bots on delegate** (global off switch, on by
  default) and **Bot webhook dir** (optional, `~` expanded).

## [0.1.0]

Initial release — the Roam side of the self-hosted Vercel Board integration (Phase 2a).

- Server-side board HTTP client (`src/client.ts`) against `/api/board`: create / list / get / claim / complete / fail
  tasks and the inbox-events doorbell. Owner token read fresh per call from the local token file (`src/token.ts`),
  never hardcoded, logged, or exposed.
- Agent tools (`viperfx__board__*`): `delegate_to_board`, `list_board_tasks`, `get_task`, `claim_task`,
  `complete_task`, `fail_task`, `status`.
- Durable deliver-back loop: watches the board doorbell and reconciles delegated tasks, pushing a terminal task's
  result back into the origin session via `SessionControl.send`. Board task → origin session map and held claims in a
  local SQLite store (`store.ts`). Fail-open throughout.
- Owner preference + Preferences → Board section (enable, board URL, channel, profile prefix, optional token path),
  synced into the store while the owner holds the service.
- Off by default.
