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
viperfx__board__delegate_to_board({ task, bot })    // ASYNC: mint + track + wake; the result returns later in-session
viperfx__board__delegate_and_wait({ task, bot })    // SYNC: mint + track + wake, then BLOCK and return the result inline
// … the bot does the work and POSTs its result back …
// → the result is delivered into THIS session automatically, and (optionally) saved as a document
```

- **`delegate_to_board`** mints a local task id, records the task (origin session, bot, text, channel, a single-use
  nonce), and wakes the bot's webhook with the **whole task** in the body: the task text, the one-time `callbackUrl`
  (`<base>/x/viperfx.board/result/<taskId>`), and the `nonce`. The bot needs nothing else.
- When the bot **POSTs its result** (`{ nonce, result }`, or `{ nonce, error }` on failure) to that URL, the result is
  delivered into the origin session as a message from the Board plugin, the task is marked delivered, and — for a
  substantial completed result — a durable Markdown document is filed in the session's project.
- **`delegate_and_wait`** is the **synchronous** sibling: it wakes the bot exactly as `delegate_to_board`, then
  **blocks server-side** until the bot's result is recorded or the wait times out, and returns it **inline** in one
  tool call (`{ taskId, state, result?, error? }`, `state` one of `completed` / `failed` / `timeout`). Use it when you
  must have the bot's answer before the turn continues — above all **inside a Kurowire grid** (see *Synchronous bot
  step inside a grid*). Waiting is **event-driven** (a waiter resolved by the result route, raced against a timeout),
  and an inline-wait task's result is delivered **inline only** — recorded and saved as a doc, but not pushed back as
  an async message, so a grid agent that has already returned is not re-woken. It is for **fast** bots; slow ones keep
  using the async `delegate_to_board` + the watchdog.
- **`reply_to_task`** re-wakes the bot with a follow-up as a fresh task (a fresh nonce) and re-opens the task for
  another result — use it to answer a bot's question, ask for a revision, or add context, even after it finished. A
  reply to an inline-wait task is an ordinary async round (the flag is cleared).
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

## Reliability: the timeout watchdog

Native delivery is **push-only** — there is no board backstop or reconcile loop. A **server-side watchdog** keeps a
bot that never POSTs from hanging the caller: a sweep runs once at startup and then every 60 seconds, and any pending
task that has waited past the configurable timeout is closed out gracefully.

- It marks the task with a distinct `result_state = 'timeout'` (auditable apart from a bot-reported failure; surfaced
  to the tools and pane as a **failed** outcome with the reason *“No response from bot … within N minutes”*).
- It delivers a clear **“timed out — no result after N minutes”** message into the **origin session**, so a waiting
  caller (often a closed-room grid agent) un-blocks and can proceed — re-wake the bot, ping it, or move on.
- It refreshes the Board pane.

It is **durable** (the state lives in the store, so a task that timed out while Pi was down is closed on the next
load) and **idempotent** (each task times out exactly once). The timeout is measured from the last **(re)wake**, so a
`reply_to_task` follow-up restarts the clock. A **late result that still arrives after a timeout is accepted**: the
watchdog never consumes the nonce, so the result route overwrites the timeout outcome with the real one.

Set **Time out pending tasks after (minutes)** in Preferences → Board (default **30**; `0` disables the watchdog).
Recovery is unchanged: `reply_to_task` to re-wake the bot (a fresh nonce, a fresh round), or ask the bot to POST again.

## Reliability: pinging a bot (`ping_bot`)

Before handing a bot real work, check it is alive. `ping_bot({ bot })` sends a **lightweight liveness ping** — a tiny
tracked task whose only instruction is to reply at once. Its semantics are two-layer:

- **Synchronous** — the return carries `woke`: whether the bot's wake webhook accepted the doorbell (reachable and
  wired).
- **Asynchronous** — the bot's heartbeat returns through the same native result route and is delivered into the
  session like any result. `woke: true` plus a heartbeat message arriving shortly after means the bot is actually
  answering. If no heartbeat comes within the task timeout, the watchdog delivers a timeout notice instead.

Secrets stay off the wire (it rides the same wake path, which never logs or returns the webhook URL/key). An unknown
bot is refused with `error` + `knownBots` and no task, exactly like `delegate_to_board`.

## Requirements

- The bot's node must be able to reach Pi's HTTP front on forge over the tailnet: a Tailscale grant letting
  `tag:grokbot` reach `forge` on `tcp:443`. Validate it with `GET /x/viperfx.board/ping`.
- Each bot's Cursor routine must read `{ taskId, text, callbackUrl, nonce }` from its wake body, do the work, and
  `POST callbackUrl { nonce, result }` (or `{ nonce, error }`). See the RUNBOOK.

## Configuration (Preferences → Board)

Off by default. Settings: **Enable**, **Wake bots on delegate**, **Per-project channels**, **Show the Board fold in
the sidebar**, **Save results as documents** (+ the minimum result length), **Flag pending tasks stale after** (hours;
default 24, `0` to disable the cue), **Time out pending tasks after** (minutes; default 30, `0` to disable the
watchdog), the **Fallback channel** label, the **Callback base URL** (Pi's HTTP front the bot POSTs to; defaults to
`https://forge.tail87a29.ts.net`), and the optional **Bot webhook dir** / **Bot catalog file** paths.

## Tools

`viperfx__board__list_bots`, `delegate_to_board`, `delegate_and_wait`, `ping_bot`, `reply_to_task`,
`list_board_tasks`, `get_task`, `status`.

## Synchronous bot step inside a grid

Inside a [Kurowire](https://github.com/pasevin) grid, an agent's turn-end is read as its task answer and delivered up
the chain. So a grid agent must **never** make the async `delegate_to_board` its last act: it would have to end its
turn to wait for the result, and the grid would deliver a premature "delegated, running" answer and strand the real
one. Grid agents also cannot poll or sleep (no timers in the Code Mode sandbox).

The reusable block is `delegate_and_wait`: it blocks server-side and returns the real result **in the same turn**.

> In this step, call `viperfx__board__delegate_and_wait({ task: "<the work>", bot: "<slug>" })`. It returns the bot's
> result inline. Use the `result` to compose your answer, **then end your turn** — the grid delivers your REAL answer
> up the chain. Do NOT use `delegate_to_board` for a bot step whose result this turn depends on: it returns later,
> after your turn has already ended, so the grid would deliver a premature answer.

If the wait times out (`state: "timeout"`), decide in-turn: proceed without the bot, or note the timeout in your
answer. A late result is still recorded on the task (readable with `get_task`) but is not pushed back into the room.

**Duration:** Chord puts no fixed timeout on a live served call, and a worker is only stopped after five *idle*
minutes — never while actively awaiting — so the block is safe; the only real limit is that a process restart loses
the in-memory waiter. The wait is kept short (default 5 min, capped 1–15) because it is for **fast** bots. For a bot
that routinely takes longer, use the async `delegate_to_board` and let the watchdog close the task out.
