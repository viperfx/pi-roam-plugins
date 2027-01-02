# Board

`viperfx.board` — delegate a task to an external Grok roster bot from a Roam session and get the bot's result
delivered back **in that same session**, with no external board in the loop. Off by default.

**Native-only (v0.12.0).** The plugin's own SQLite store is the sole task store. A delegated task is tracked locally,
the bot is woken over its per-bot webhook (the task text + a single-use callback URL + nonce travel in the body), and
the bot POSTs its result straight back to a nonce-guarded `crossSite` route on Pi, which delivers it into the origin
session. There is no `vb serve`, no Vercel Board, no owner-token file, no token-proxy, and no executor `board` app.

## What it does

From any session (the board on, a `bot` chosen):

```
viperfx__board__list_bots()                         // which bots, their purpose, how to task them
viperfx__board__delegate_to_board({ task, bot })    // mint + track the task, wake the bot
// … the bot does the work and POSTs its result back …
// → the result is delivered into THIS session automatically, and (optionally) saved as a document
```

- **`delegate_to_board`** mints a local task id, records the task (origin session, bot, text, channel, a single-use
  nonce), and wakes the bot's webhook with the **whole task** in the body: the task text, the one-time `callbackUrl`
  (`<base>/x/viperfx.board/result/<taskId>`), and the `nonce`. The bot needs nothing else.
- When the bot **POSTs its result** (`{ nonce, result }`, or `{ nonce, error }` on failure) to that URL, the result is
  delivered into the origin session as a message from the Board plugin, the task is marked delivered, and — for a
  substantial completed result — a durable Markdown document is filed in the session's project.
- **`reply_to_task`** re-wakes the bot with a follow-up as a fresh task (a fresh nonce) and re-opens the task for
  another result — use it to answer a bot's question, ask for a revision, or add context, even after it finished.
- The **Board pane** and `list_board_tasks` / `get_task` read the store: each task shows `pending` → `completed` /
  `failed`, with the result snippet, the bot, and whether this session delegated it.

## The native callback path (how the result returns)

Two anonymous `crossSite` routes on Pi's HTTP front (contributed via the `Http` registry):

- **`GET /x/viperfx.board/ping`** → `200 {ok:true}` — carries nothing, reads nothing. For validating that the bot's
  node can reach forge on `tcp:443`.
- **`POST /x/viperfx.board/result/:taskId`** — reads `{ nonce, result | error }`, validates the **single-use** nonce
  issued for that tracked task (constant-time compare), and on success delivers the result into the **origin session**
  via `SessionControl.send`, records the outcome, saves the durable document, and refreshes the pane. A bad/used nonce
  → **401**, an unknown task (or the board off) → **404**; nothing is delivered and nothing is leaked. The delivery
  `requestId` is round-scoped (a hash of the round's nonce), so a `reply_to_task` follow-up delivers a distinct message
  while a replayed callback within one round is deduplicated by the session.

This is the **sole** delivery path. It is **push-only**: if a bot never POSTs, its task stays `pending` (see
*Durability* below).

## Result documents

When a delegated task returns a **completed** result with at least `minResultChars` characters, the result is also
saved as a durable Roam Markdown document — a project artifact — in addition to the in-session message. The document
carries YAML frontmatter (`type: BoardResult`, task id, bot, channel, project, delegating session, completed-at), the
original task text, and the full result. It lands in the session's project workspace when it has one, else the
session's own workspace. Strictly fail-open and idempotent (one document per task): a failed document never blocks the
in-session delivery, which is the primary record. Turn it off, or tune the length threshold, in Preferences → Board.

## Board pane (live, project-scoped)

A session-area side entry ("Board", added from the "+" menu) shows **this session's project's** tasks from the store,
reactively pushed. The server refreshes the snapshot whenever the store changes for a viewed channel (a delegate, a
follow-up, a returned result, or a dismiss), so the pane re-renders live with no web-side poll timer (a ~5 s poll
fallback covers the moments the reactive subscription is not ready).

Each card leads with the **bot** and a **state badge** (Pending / Completed / Failed — icon + word, never colour
alone), so it reads as a delegated task, not a message; the task text is a single clamped secondary line. A completed
task shows a one-line result preview and, when one was saved, an **Open result doc** link; a failed task shows its
error. Tasks are grouped **Pending / Completed / Failed**, each with a count and a collapsible heading, newest-first
within each group; this session's own delegations are marked.

**Clearing stale tasks.** The board is push-only, so a one-off task a bot never answers would otherwise sit in Pending
forever. A pending task older than **Flag pending tasks stale after** hours (default 24, `0` to disable) is flagged
*No reply*. Each card has a **Dismiss** action and each group a **Clear**: both **archive** the task (it leaves every
board view but stays in the store for history, never deleted) and push a fresh snapshot. Only the machine owner can
dismiss.

## Coding-rail Board fold (optional)

When the coding sidebar is scoped to one project and the board is on, a quiet "Board" row shows that project's
open-task count, expandable to those tasks. Read-only; hidden otherwise. Toggle with *Show the Board fold in the
sidebar*.

## Channels (a grouping label)

A task's `channel` is just a store/pane grouping label now (there is no board). With **per-project channels** on
(default), a delegated task is grouped under `<fallbackChannel>/<project-slug>` (the session's resolved Roam project),
so each project's tasks group together in the pane. With it off, every task is grouped under the fallback channel.

## Waking the bot

Delegating a task that names a bot fires that bot's wake webhook (a plain HTTPS POST) with the task and the one-time
callback, so the bot starts at once. The webhook URL and routine key live on the machine in per-bot `.env` files under
`~/.config/grok-bot` (`<slug>.env` with `<PREFIX>_WEBHOOK_URL` / `<PREFIX>_ROUTINE_KEY`, or plain `WEBHOOK_URL` /
`ROUTINE_KEY`). They are never entered here, never logged, never returned. Waking is strictly **fail-open**: a missing
file, missing keys, a non-2xx, or a timeout yields `woke:false` and never blocks the delegate. Turn waking off
globally with *Wake bots on delegate*.

## Bot catalog (which bot to pick, and how to task it)

`list_bots` returns each roster bot's `slug`, `name`, `purpose`, `taskHint` (how best to frame its task) and `wired`
(whether it has a readable webhook). It reads a non-secret JSON catalog at `<grokBotDir>/catalog.json` (override with
*Bot catalog file*), unioned with any bot that has a webhook `.env`. `delegate_to_board` refuses an unknown bot (no
catalog entry and no webhook) **without creating a task**, returning the known slugs so you can pick one.

## Durability trade-off

Native delivery is **push-only**. There is no board backstop and no reconcile loop: if a bot never POSTs its result
(it crashed, never ran, or its node could not reach forge), the task simply stays `pending` — surfaced in the Board
pane and by `status` (`tracked` counts the pending tasks). To recover, `reply_to_task` to re-wake the bot (a fresh
nonce, a fresh round), or ask the bot to POST again. This is the deliberate cost of removing the external board and its
long-poll reconcile.

## Requirements

- The bot's node must be able to reach Pi's HTTP front on forge over the tailnet: a Tailscale grant letting
  `tag:grokbot` reach `forge` on `tcp:443`. Validate it with `GET /x/viperfx.board/ping`.
- Each bot's Cursor routine must read `{ taskId, text, callbackUrl, nonce }` from its wake body, do the work, and
  `POST callbackUrl { nonce, result }` (or `{ nonce, error }`). See the RUNBOOK.

## Configuration (Preferences → Board)

Off by default. Settings: **Enable**, **Wake bots on delegate**, **Per-project channels**, **Show the Board fold in
the sidebar**, **Save results as documents** (+ the minimum result length), **Flag pending tasks stale after** (hours;
default 24, `0` to disable the cue), the **Fallback channel** label, the **Callback base URL** (Pi's HTTP front the bot
POSTs to; defaults to `https://forge.tail87a29.ts.net`), and the optional **Bot webhook dir** / **Bot catalog file**
paths.

## Tools

`viperfx__board__list_bots`, `delegate_to_board`, `reply_to_task`, `list_board_tasks`, `get_task`, `status`.
