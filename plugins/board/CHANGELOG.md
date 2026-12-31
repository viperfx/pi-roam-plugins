# Changelog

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
