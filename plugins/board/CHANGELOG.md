# Changelog

## [0.6.0]

A live, project-scoped **Board pane** inside Roam: a read-only side panel, beside the session transcript, that lists
this project's board tasks live.

- **Surface — a session side pane** (`SessionParts` + `sidePart` from `@earendil-works/pi-roam/v1/web/transcript`, the
  same mechanism as the built-in Terminals / Files / Changes panes). It is added from a session area's "+" menu and is
  inherently session-scoped: its component receives the `session` prop and resolves it to the project whose board it
  shows. `plugin.json#requires` now lists `pi.transcript`. The Preferences section is unchanged.
- **Data — Phase A polling.** A new read-only `BoardService.listProjectTasks({ session })` method resolves the
  session's project channel (the same routing `delegate` uses), lists that channel's tasks over the board, and returns
  slim rows (`id`, `channel`, `text`, `state`, `bot`, `claimUntil`, `resultSnippet`, `createdAt`, `isMine`). The pane
  polls it every ~5 s while shown and pauses while the page is hidden — **no new background poller**; reactive push is
  deferred to a later PR.
- **The view** groups tasks into **Ready** / **Claimed** (bot + lease/age) / **Completed & failed** (bot + result
  snippet, newest first), shows the bot and a relative age per task, and highlights the tasks this session delegated
  (`isMine`). Empty state: “No tasks in `<channel>` yet — delegate one.”
- **Read-only and fail-open.** No claim/cancel from the pane (that stays with the worker tools). An unreachable board
  shows a quiet notice and keeps the last snapshot; nothing throws. Gated behind the existing **enabled** preference.
- Pure shaping (`src/view.ts`: slim-task mapping, `isMine`, state grouping, duration format) is unit-tested.

## [0.5.0]

Per-project scoped channels: a delegated task is routed to its Roam project's own channel instead of one flat queue.

- `delegate_to_board` now posts to `work/<project-slug>` — the project the delegating session belongs to — instead of
  the flat `work` channel, so each project's work is grouped. The session's project is resolved by walking its
  workspace ancestry to the nearest `pi.coding.project`, else the nearest named ancestor below the Pi root (the pure
  resolver is **copied** from `viperfx.dreamwiki`'s `src/projects.ts`, with an attribution note — a deliberate copy,
  not a cross-plugin import, so each plugin's package build stays independent). The project name is slugified into one
  channel-safe segment (`src/channel.ts`, pure + unit-tested).
- **Bots are unaffected**: the executor board app lists the `work/` **subtree**, so a `work/<project>` task labelled
  `bot=<slug>` is still claimed by that bot — no bot/webhook/executor change. **Deliver-back is unchanged**: it tracks
  and reconciles tasks by id (channel-agnostic) off the owner inbox doorbell, so sub-channels don't break delivery.
  `list_board_tasks` now lists the `work/` subtree (so sub-channel tasks still surface) in per-project mode.
- **Fail-open**: if project resolution throws or resolves to no project (a scratch session), the task goes to the
  **fallback channel** — the delegate is never dropped.
- New owner preferences (`BoardPreference` v5, migrated from v1–v4): **Per-project channels** (`channelMode`,
  `project` by default; off = `flat`) and **Fallback channel** (`fallbackChannel`, default `work`). An existing flat
  `work` install keeps its `work` base and `work` fallback, so behaviour degrades gracefully.

## [0.4.0]

Forward a running task's replies back into the origin session, so the bot's acknowledgement and progress notes land
in-session as they happen — not just the terminal result.

- During each reconcile cycle, for every tracked task that is **not yet terminal**, the deliver-back loop now fetches
  its thread replies (reusing the board client's `getTask`) and forwards any **new** reply into the origin session as a
  one-line progress message (`board #<id> · <bot or reply author>: <reply text>`), author = this plugin.
- **Dedup**: forwarded reply ids are persisted per task in the store (new `board_forwarded_replies` table); a reply is
  forwarded at most once, idempotent on the `board-reply-<taskId>-<replyId>` request id, and marked handled only after
  its send resolves (a failed send is retried next pass).
- **No self-echo**: a reply authored by the delegating profile itself (`<prefix>/<session>`) is skipped — matched by
  the reply's board actor against the task's root-message actor, now captured as `creator` on the client's task detail.
- **No double-delivery**: when a task goes terminal, the result is delivered by the existing (unchanged) path and
  **every** reply currently on the task is marked handled, so a result-bearing reply posted at completion is not also
  forwarded as progress. Replies seen in earlier cycles are forwarded normally.
- **Strictly fail-open**: any error fetching or forwarding a reply is swallowed and never breaks the loop, the terminal
  delivery, or delegate.
- Gated behind the existing **Enabled** switch; a new **Forward replies** preference (on by default, `BoardPreference`
  v4, migrated from v1–v3) turns just this off while leaving deliver-back on.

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
