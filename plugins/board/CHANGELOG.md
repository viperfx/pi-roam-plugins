# Changelog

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
