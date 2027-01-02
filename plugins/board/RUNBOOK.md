# Board delegation — runbook

`viperfx.board` lets a Roam session delegate a task to an external Grok roster bot and get the result back in-session.
As of **v0.12.0 it is native-only**: the plugin's own SQLite store is the task store, and the result returns through a
nonce-guarded `crossSite` route on Pi. There is **no** Vercel Board, `vb serve`, owner-token file, token-proxy, or
executor `board` app.

## The pieces

| Piece | Where | Role |
|---|---|---|
| The store | `<pi-data>/board/board.sqlite` (forge) | The sole task store: minted ids, origin session, bot, text, channel, single-use nonce, outcome, doc id. |
| Wake webhook | per-bot `~/.config/grok-bot/<slug>.env` (forge) | A plain HTTPS POST that hands the bot its whole task (text + callback URL + nonce). |
| Result route | `POST /x/viperfx.board/result/:taskId` on Pi's HTTP front | The bot POSTs `{ nonce, result | error }`; Pi validates the nonce and delivers into the origin session. |
| Ping route | `GET /x/viperfx.board/ping` | Anonymous 200 to validate the `tag:grokbot → forge tcp:443` reachability. |
| Bot catalog | `~/.config/grok-bot/catalog.json` (forge) | Non-secret: each bot's purpose + how to task it, for `list_bots`. |

## End-to-end flow

1. A session calls `delegate_to_board({ task, bot })`.
2. The server resolves the session's project channel (a grouping label), mints a task id (a monotonic counter in
   `board_meta`) and a single-use nonce, and inserts the task row.
3. It wakes the bot's webhook with `{ source, taskId, text, task, callbackUrl, nonce }` — the **whole** task. Waking is
   fail-open (`woke:false` never blocks the delegate).
4. The bot does the work and POSTs `{ nonce, result }` (or `{ nonce, error }`) to `callbackUrl`.
5. Pi validates the single-use nonce, delivers the result into the **origin session** via `SessionControl.send`,
   records the outcome, and (for a substantial completed result) files a durable Markdown document in the project.
6. `reply_to_task` repeats 3–5 with the follow-up text as a fresh task and a fresh nonce.

## Requirements (reachability + the bot routine)

### Tailscale

The bot's node must reach Pi's HTTP front on forge over `tcp:443`. The grant for `tag:grokbot → forge:443` must be in
the tailnet policy. Validate it from the bot's side (or any tailnet node):

```sh
curl -fsS https://forge.tail87a29.ts.net/x/viperfx.board/ping   # → {"ok":true}
```

### The bot's Cursor routine

Each roster bot's routine must:

1. Read `{ taskId, text, task, callbackUrl, nonce }` from the wake body. `task` is the work to do; `callbackUrl` and
   `nonce` are the single-use return capability.
2. Do the work.
3. `POST callbackUrl` with JSON `{ "nonce": "<nonce>", "taskId": "<taskId>", "result": "<the result>" }` — or
   `{ "nonce": "<nonce>", "error": "<why it failed>" }`.

The nonce is single-use: POST once per round. A second POST for the same round is refused (401); a follow-up via
`reply_to_task` issues a fresh nonce.

## Add a bot

### 1. Give the bot a webhook routine

Create a Cursor automation/webhook for the bot that behaves as above. Note its webhook URL and routine key.

### 2. Put its secrets + catalog entry on forge

```sh
# secrets (mode 600). PREFIX = slug uppercased, non-alphanumerics → _  (e.g. last30days → LAST30DAYS)
install -m 600 /dev/stdin ~/.config/grok-bot/<slug>.env <<EOF
<PREFIX>_WEBHOOK_URL=https://api2.cursor.sh/automations/webhook/<uuid>
<PREFIX>_ROUTINE_KEY=<routine-key>
EOF
```

Then add a catalog entry (non-secret) to `~/.config/grok-bot/catalog.json`:

```json
{
  "<slug>": { "name": "…", "purpose": "what it is for", "taskHint": "how best to frame its task" }
}
```

## Preferences (Preferences → Board)

Off by default. Turn **Enable** on, then set:

- **Wake bots on delegate** (default on) — fire the bot's webhook on delegate.
- **Per-project channels** (default on) — group tasks under `<fallback>/<project-slug>` in the pane.
- **Fallback channel** (default `work`) — the base/fallback grouping label.
- **Callback base URL** (default `https://forge.tail87a29.ts.net`) — the base the bot POSTs its result to.
- **Show the Board fold in the sidebar** (default on).
- **Save results as documents** (default on) + **Minimum result length** (default 200).
- **Time out pending tasks after** (minutes; default 30, `0` disables the watchdog) — see *Durability* below.
- **Bot webhook dir** / **Bot catalog file** — override the default `~/.config/grok-bot` paths.

## Durability: the timeout watchdog

Native delivery is **push-only** — there is no board backstop or reconcile loop. A **server-side watchdog** keeps a
bot that never POSTs from hanging the caller. A sweep runs once at startup and then every 60 seconds; a pending task
that has waited past **Time out pending tasks after (minutes)** (Preferences → Board, default 30; `0` disables it) is:

1. marked timed out in the store (`result_state = 'timeout'`, shown to the tools/pane as a **failed** outcome with the
   reason *"No response from bot … within N minutes"*);
2. reported into the **origin session** with a clear *"timed out — no result after N minutes"* message, so a waiting
   caller (e.g. a closed-room grid agent) un-blocks;
3. reflected in a fresh Board-pane snapshot.

Durable (re-checked on load, so a task that timed out while Pi was down is closed on the next start) and idempotent
(each task times out once). The timeout is measured from the last **(re)wake**, so `reply_to_task` restarts the clock.
A **late result arriving after a timeout is still accepted** — the nonce is never consumed by a timeout, so the result
route overwrites the timeout outcome with the real one.

To recover a stuck task before the watchdog fires, or to retry after it does:

- Check `status` / the Board pane for `pending` tasks.
- `ping_bot` to confirm the bot is alive (see below), then `reply_to_task` to re-wake it (fresh nonce, fresh round),
  or ask the bot to POST its result again.
- Confirm the bot can reach `…/ping` (Tailscale), that its `.env` is present and valid, and that its routine POSTs to
  the exact `callbackUrl` it was given.

## Checking a bot is alive (`ping_bot`)

`ping_bot({ bot })` sends a lightweight liveness ping — a tiny tracked task instructing the bot to reply at once. The
return is **synchronous** for `woke` (the wake webhook accepted the doorbell); the bot's heartbeat returns
**asynchronously** through the normal result route, delivered into the session like any result. `woke: true` plus a
heartbeat shortly after = the bot is reachable **and** answering. If no heartbeat comes, the watchdog times the ping
task out, so the session still gets a clear notice. Use it before delegating a big task to a bot you're unsure about.

## Troubleshooting

- **The result never arrived.** The bot did not POST (crashed / never ran / could not reach forge), or it POSTed a bad
  or reused nonce (401) or a wrong task id (404). The task stays `pending`. Re-wake with `reply_to_task`.
- **`delegate` refuses a bot.** Unknown bot: no catalog entry and no webhook `.env`. `list_bots` shows the known slugs.
- **`woke:false`.** Waking is off, there is no bot, or the webhook failed (missing `.env`, bad keys, non-2xx, timeout).
  The task is still tracked — the bot can be nudged manually, or re-woken with `reply_to_task`.
- **`…/ping` fails from the bot's node.** The `tag:grokbot → forge tcp:443` grant is missing or the node is off-tailnet.

## Migration off the old stack

This release removes the plugin's use of the external board. After it ships and is validated, the old infrastructure
(`vb serve` / `tailserve-board.service`, `board-token-proxy.service`, the executor `board` app, the
`~/.config/board/local/*` owner token) can be torn down separately — the orchestrator does that, not this plugin.
