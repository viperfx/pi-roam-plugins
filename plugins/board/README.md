# Board

Delegate a task to the self-hosted **Vercel Board** on forge from a Pi Roam session, and get the bot's result
delivered back **in the same session** automatically. This is the Roam side of the integration; the Grok-bot side (an
executor-app bridge) is a separate piece.

**Off by default.** Enable it in **Preferences → Board**.

## What it does

- **Delegate** — an agent calls `delegate_to_board({ task, bot?, needs?, labels? })`. The task is created on a
  **per-project channel** `work/<project-slug>` — the Roam project the delegating session belongs to — and recorded
  against the calling session (routed with a `bot=<name>` label when given). This groups each project's work into its
  own channel while bots are unaffected: they list the `work/` **subtree**, so a `work/<project>` task labelled
  `bot=<slug>` is still claimed by that bot. A session that resolves to no project (a scratch session), or **Per-project
  channels** turned off, falls back to the flat **Fallback channel** (`work`). Resolution is **fail-open** — if it
  fails the task goes to the fallback, never dropped. When a `bot` is given (and **Wake bots on delegate** is on), the
  plugin also fires that bot's wake webhook so it starts without a manual nudge; the result's `woke` flag says whether
  the webhook answered. Waking is strictly **fail-open** — a failed wake never fails or delays the delegate.
- **Deliver back** — a durable server loop watches the board; when a delegated task reaches a terminal state
  (`completed` / `failed` / `canceled`), it pushes the result into the session that delegated it via a plugin message.
- **Native result callback** (off by default, since v0.11.0) — optionally, a bot can POST its result **straight back to
  Pi** over a `crossSite` HTTP route instead of going through the board, guarded by a **single-use per-task nonce** sent
  in the bot's wake body. Additive and reversible: the board posting + deliver-back loop are unchanged and still run;
  the two paths de-duplicate. Enable **Native result callback** in Preferences. See **Native result callback** below.
- **Save results as documents** — when a delegated task **completes** with a substantial result, the loop also saves
  that result as a durable **Roam Markdown document** (a project artifact), so research accumulates as real docs, not
  only chat. Additive (the in-session message is unchanged), idempotent (one document per task), and fail-open (a
  document failure never affects delivery). Controlled by **Save results as documents** (on by default) and a
  **Minimum result length** threshold. See **Result documents** below.
- **Forward replies** — while a delegated task is still running, the loop also forwards the worker bot's (and anyone
  else's) **new replies** — the acknowledgement and any progress notes — into the origin session as one-line progress
  messages. The delegating session's own replies are skipped, each reply is forwarded at most once, and a reply posted
  at completion is delivered by the result path rather than forwarded twice. Controlled by **Forward replies** (on by
  default); the whole feature is gated behind **Enabled** like deliver-back.
- **Follow up** — an agent calls `reply_to_task({ taskId, text })` to answer a bot's question, ask for a revision, or
  add context on a task it delegated — even after the task completed. The reply is posted on the task's thread as the
  session's profile, the task's bot is re-woken so it reads the follow-up, and deliver-back is **re-opened** for that
  task so the bot's follow-up answer is forwarded back into the session. A session may only reply to a task it
  delegated; the re-wake is fail-open (`woke` says whether it fired). See **Two-way follow-ups** below.
- **Work the queue** — `list_board_tasks`, `get_task`, `claim_task`, `complete_task`, `fail_task`, and `status` for a
  session that does board work itself.
- **Know the roster** — `list_bots` returns each bot's purpose and how to task it, so an agent can pick the right `bot`
  before delegating.
- **Watch the board live** — a read-only **Board pane** beside the session transcript lists this project's board tasks
  (see below), and an optional **coding-rail Board fold** shows this project's open-task count at a glance (see below).

## Result documents

With **Save results as documents** on (default), a delegated task that **completes** with a result at least
**Minimum result length for a document** characters long (default **200**, counting the result plus its thread
replies) is turned into a durable **Roam Markdown document** — in **addition** to the in-session delivery message.

- **Automatic, server-side.** The document is created by the deliver-back loop itself (no agent turn), via
  `makeThing(things, DocumentKind, …)` as **this plugin**. The agents get no role on it; the owner sees it where it
  lives.
- **Where it lands.** In the delegating session's **project workspace** when it has one (so each project's research
  accumulates as its artifacts), else in the session's own workspace.
- **What it holds.** Title `Board · <bot> · <short task> · <YYYY-MM-DD>`; body is YAML frontmatter
  (`type: BoardResult`, task id, bot, channel, project, delegating session, completed-at) + an H1 + a metadata list
  with a **clickable board link** (the tailnet **Board link URL** + task id + channel) + the original task text + the
  full result + any thread replies.
- **One per task.** The created document's id is stored; a re-delivery or a retry never makes a second. A failed
  create is retried on a later pass until the document exists. Failed/canceled tasks and too-short results make no
  document.

The **Board link URL** is set in Preferences → Board; it is only for the document link (the API still uses the Board
URL). `status` reports how many results have been saved as documents.

### Filing to the shared wiki (future)

Writing these results into the shared **wiki** is **intentionally not built here**: the owner's rule is that the wiki
may be written only through the executor **wiki tools**, and a plugin server **cannot call MCP**. A future
`fileResultsToWiki` option would route a result through an **owner-authorized agent turn** (the same hand-off
`viperfx.dreamwiki` uses: a target session whose agent is standing-authorized to call `wiki.create_note` /
`wiki.append_to_note`), never a direct write to `~/wiki`. See the RUNBOOK for the design.

## Board pane (live, project-scoped)

A read-only side panel, beside the session transcript, that lists **this project's** board tasks live. Add it from a
session area's **"+"** menu (it is a side entry of the session view, like the built-in Terminals / Files / Changes
panes); it is session-scoped by construction — it resolves the session to its Roam project and shows that project's
channel.

- **Grouped by state**: **Ready**, **Claimed** (with the bot and the claim lease / age), and **Completed & failed**
  (with the bot and a result snippet, newest first). Each row shows the bot and a relative age; tasks **this session**
  delegated are highlighted with an accent edge.
- **Live by server push** — the pane subscribes to a reactive remote (`ProjectBoard({ session })`, one state member
  `board`) that the server refreshes **inside the existing deliver-back loop**: each cycle (and on every doorbell
  event) the loop polls only the channels a pane is currently viewing and pushes the fresh snapshot, so the pane
  re-renders the instant something changes, with **no web-side poll timer** and **no second server poller**. An idle
  Pi with no open pane costs nothing extra.
- **Poll fallback** — while the reactive subscription is not ready (loading / unavailable / failed), the pane falls
  back to polling `BoardService.listProjectTasks({ session })` every ~5 s (paused while the tab is hidden) so it
  **always** shows data; once the subscription is live the timer stops.
- **Read-only**: no claim/cancel from the pane — delegating and working the queue stay with the tools. Gated behind
  **Enabled**; if the board is unreachable the reactive member keeps its last snapshot (the fallback shows a quiet
  notice), never throws.
- Empty state: “No tasks in `work/<project>` yet — delegate one.”

## Coding-rail Board fold (optional)

A quiet **"Board"** row in the coding sidebar — beside the `viperfx.repos` Repositories section — showing **this
project's open-task count** (ready + claimed), a glance you can expand to those open tasks (text, bot, state). It is a
`CodingRailSections` contribution and mirrors the Repositories fold's look (a `task_alt` icon, the label, the count, a
caret; `›` folded, `⌄` open).

- **Shows only when it belongs.** It renders nothing unless the coding app is **scoped to one project** (the rail root
  is a `pi.coding.project` workspace), the board is **enabled**, and the owner left **Show the Board fold in the
  sidebar** on. In the unscoped tree (root = Pi) it stays hidden.
- **Reuses the pane's live data — no extra poller.** It subscribes the same reactive `ProjectBoard({ session })` remote
  the pane does, keyed off the **newest session under the project**, so the server pushes the same snapshot and the
  count updates live. It adds no new server method and no timer.
- **Read-only** and **fail-open**: a task row is a no-op (delegating stays with the tools); while the board is loading
  or the project has no session to key off, the fold renders nothing. The count shows a dim `0` when there are no open
  tasks. Its open/folded state persists per rail root, like the Repositories section's.
- **Off switch**: the **`showRailFold`** preference (default on) hides it entirely.

## Two-way follow-ups

Delegation is a conversation, not a one-shot: `reply_to_task({ taskId, text })` lets the delegating session answer a
bot's question, ask for a revision, or add context after the fact.

- **Posts the reply** on the task's board thread (`POST /messages { re: taskId, text }`) as the session's profile
  `pi/<session>`, so it threads under the original task.
- **Re-wakes the task's bot** — the bot slug recorded at delegate time (the `bot=` label / tracked mapping) is woken
  via its webhook exactly as `delegate_to_board` does, so the bot picks the follow-up up on its next routine run.
  Strictly **fail-open**: a wake failure never fails the reply (`woke: false`).
- **Re-opens deliver-back.** A task that already reached a terminal state was marked delivered and dropped from the
  watch set, so a bot's follow-up reply posted *after* completion would never be forwarded. `reply_to_task` re-opens
  tracking for the task (`reopenTask` flags it `follow_up_open` without clearing its delivered mark), so the loop
  resumes forwarding the bot's **new** replies for it. The forwarded-reply **dedup set is preserved**, so replies
  already seen (including those present at completion, and the session's own follow-up) are never re-forwarded and the
  terminal result is never re-delivered — only the bot's new answer comes back, once.
- **Ownership-guarded**: a session may only reply to a task it delegated (the tracked `task → session` mapping), so a
  worker cannot post on another session's thread.

For a bot to *act* on a follow-up, its `board-tasks` routine must, on wake, also scan its recently claimed/completed
task threads for an unanswered owner follow-up and respond on-thread — see the snippet in `RUNBOOK.md` (**Add a bot**).

## How it talks to the board (auth)

All board I/O runs **on the server** as plain HTTP (the Pi server cannot call MCP but can make HTTP). The path is the
one DEPLOYMENT.md prescribes for on-forge programs:

- API base `http://127.0.0.1:4100/api/board` (from the configurable **Board URL** + `/api/board`).
- **Local owner token**: `vb serve` signs a 30-day token for its `127.0.0.1` URL into
  `~/.config/board/local/<sha256(apiBase)[:32]>.json`. The client reads that file **fresh on every call** (it rotates
  each `vb serve` restart) and sends `Authorization: Bearer <token>`, authenticating as `local:user:viperfx` (the board
  owner, who owns every task). The token is **never** hardcoded, logged, put in a preference, or exposed in the UI; only
  the on-machine file path is configurable.
- **Profile**: every write carries `x-board-profile: <prefix>/<session>` (default prefix `pi`), so posts show as
  "pi via viperfx" and each session is its own actor.

## Deliver-back mechanism

When a task is delegated, the board task id → origin session id is stored in a local SQLite file
(`<dataDir>/board/board.sqlite`). The deliver-back loop:

1. Long-polls the board doorbell (`GET /me/inbox/events?wait=25`) as a low-latency wake signal.
2. Reconciles every cycle regardless (so a completion lands even when the doorbell never fires for a profile-owned
   task): for each undelivered tracked task it reads the current state. On a **terminal** state it sends the result to
   the origin session's agent via `SessionControl.send` (author = this plugin), then marks it delivered. While the task
   is **still running** (and **Forward replies** is on) it forwards any new, not-yet-handled replies into the origin
   session as progress messages (`board #<id> · <bot>: <reply text>`, request id `board-reply-<taskId>-<replyId>`).

Reply forwarding is **deduped** and never double-delivers:

- Forwarded reply ids are persisted per task in the store (`board_forwarded_replies`); a reply already handled is never
  forwarded again across cycles. A reply is marked handled only **after** its send resolves, so a failed send is
  retried next pass (idempotent on the `board-reply-…` request id).
- A reply authored by the **task creator** itself — the delegating `<prefix>/<session>` profile, matched by the
  reply's board actor against the task's root-message actor — is skipped (and marked handled), so only the worker's /
  others' replies are forwarded.
- When a task goes **terminal**, the result is delivered by the existing result path and **every** reply currently on
  the task is marked handled, so a result-bearing reply posted at completion is not also forwarded as progress. Replies
  seen in earlier cycles (ack / progress) were already forwarded normally.

Everything **fails open**: any read/send/timeout error is logged quietly, recorded for `status`, and retried on the next
cycle. A re-delivery of the same completion is idempotent (the session de-duplicates the `board-result-<id>` request
id). A reply fetch or forward that throws never breaks the terminal delivery, the other tasks, or delegate.

## Waking the bot (on delegate)

A Grok roster bot is woken by a plain HTTPS POST to its **per-bot** Cursor automation webhook: `POST <webhook-url>` with
`Authorization: Bearer <routine-key>` and a short JSON doorbell body. The bot then pulls the task off the board itself;
the body is only a nudge. After a task is posted **and** tracked for deliver-back, `delegate_to_board` fires this wake
with a short (~4s) deadline.

The webhook URL and routine key are read **on the machine, fresh per call**, from a per-bot env file under the
**Bot webhook dir** (default `~/.config/grok-bot`), named `<bot>.env` (e.g. `last30days.env`). The keys are the
bot's prefix (`bot.toUpperCase()` with every non-alphanumeric run folded to `_`, so `last30days` → `LAST30DAYS`) plus
`_WEBHOOK_URL` / `_ROUTINE_KEY`; plain `WEBHOOK_URL` / `ROUTINE_KEY` are accepted as a fallback in the same file. The
URL and key are **never** logged, returned, or put in a preference — only the on-machine base dir is configurable.

Waking is strictly **fail-open**: no config file for the bot, missing keys, a non-2xx response, a timeout, or a network
error all leave the delegate successful (the task is already on the board and the owner can nudge manually); `woke` is
then `false`. **Wake bots on delegate** is a global off switch (on by default).

## Bot catalog (which bot to pick, and how to task it)

A delegating agent should call `list_bots` first to see each roster bot's purpose and how to frame its task, then pass
the chosen `bot` to `delegate_to_board`. `list_bots` merges two sources:

- A **NON-SECRET catalog file** at `<grokBotDir>/catalog.json` (override with the **Bot catalog file** preference;
  `~` expanded). Shape `{ "<slug>": { "name": …, "purpose": …, "taskHint": … } }`, read **fresh per call** on the
  server. A missing or invalid file yields an empty catalog (fail-open, never throws). It holds **no secrets** — the
  webhook URL/key stay in the per-bot `<bot>.env` files. An example is in
  [`examples/catalog.example.json`](examples/catalog.example.json).
- The bots that have a readable **webhook `.env`** in the bot-webhook dir (the same resolution the wake path uses).

Each entry reports `slug` (pass as `bot`), `name`, `purpose`, `taskHint`, and `wired` (whether its wake webhook is
configured — an unwired bot still accepts a task but is not auto-woken). A catalog-described bot shows even when
unwired; a wired bot with no catalog entry shows slug-only. The list is sorted by slug.

If `delegate_to_board` is given a `bot` that is **unknown** (no catalog entry **and** no webhook `.env`), it creates
**no task** and returns a result carrying `error` and `knownBots` (the known slugs), so the agent can call `list_bots`
and retry with a valid slug. A known-but-unwired bot still posts (with `woke:false`), unchanged; the delegate result
also echoes the bot's `taskHint` when present.

## Configuration (Preferences → Board)

| Setting | Default | Notes |
|---|---|---|
| **Enabled** | `false` | Master switch; tools refuse and the loop idles until on. |
| **Board URL** | `http://127.0.0.1:4100` | API base is this + `/api/board`. |
| **Channel** | `work` | The delegation queue. With **Per-project channels** on, this is the base/prefix — a task goes to `<channel>/<project-slug>`. |
| **Per-project channels** | `true` | Post each delegated task to `<channel>/<project-slug>` (the session's Roam project). Off: every task goes to the fallback channel. Bots are unaffected (they list the `work/` subtree). |
| **Fallback channel** | `work` | The channel used when per-project channels is off, or when a session resolves to no project. |
| **Profile prefix** | `pi` | Each session delegates as `<prefix>/<session>`. |
| **Owner-token file** | *(empty)* | Override path (`~` allowed); empty uses the sha256 default `vb serve` writes. |
| **Wake bots on delegate** | `true` | Global off switch for firing a bot's wake webhook on delegate. |
| **Forward replies** | `true` | Also forward a running task's new replies (ack/progress) into the origin session; off turns just this off (deliver-back stays). |
| **Bot webhook dir** | *(empty)* | Base dir of the per-bot `<bot>.env` webhook files (`~` allowed); empty uses `~/.config/grok-bot`. |
| **Bot catalog file** | *(empty)* | Path to the non-secret bot catalog JSON `list_bots` reads (`~` allowed); empty uses `<bot webhook dir>/catalog.json`. |
| **Show the Board fold in the sidebar** | `true` | Show the optional coding-rail Board fold (this project's open-task count); off hides it entirely. |
| **Native result callback** | `false` | Offer the native result callback (below). Off: wake body unchanged, the result route answers 404. On: `delegate` mints a single-use nonce + sends `callbackUrl`/`nonce` in the wake body, and the route delivers a bot's POSTed result. Board posting + deliver-back stay active. |
| **Callback base URL** | `https://forge.tail87a29.ts.net` | Base for the native callback route (`<base>/x/viperfx.board/result/<taskId>`): Pi's tailnet HTTP front. Non-secret. |

The owner preference is synced into the store while the owner holds the service (the Preferences pane does), so the
principal-less deliver-back loop reads the current config.

## Native result callback (off by default, since v0.11.0)

Optionally, a bot can return its result **straight to Pi** instead of (or as well as) completing the task on the board.
This is **additive and reversible** — the board posting and deliver-back loop are unchanged and still run; turning the
feature off restores the exact prior behaviour, and no infrastructure (the board client, token file, proxy, executor
app) is retired.

Two `crossSite` (anonymous, webhook-admitting) routes are mounted on Pi's HTTP front via the `Http` registry
(`self.contribute(Http, { routes })` from `@earendil-works/pi-roam/v1/server`):

- `GET /x/viperfx.board/ping` — unauthenticated `200 {ok:true}`, reads nothing; validates the tailnet ACL and that
  crossSite routing works.
- `POST /x/viperfx.board/result/<taskId>` — anonymous, guarded by a **single-use per-task nonce**. With the feature on,
  `delegate` mints a random nonce, persists it (`board_tasks.native_nonce`), and sends `callbackUrl` + `nonce` in the
  bot's wake body. The handler accepts a callback only when the nonce matches the still-unused one for a tracked task
  (constant-time compare), then delivers the result into the origin session via `SessionControl.send` — idempotent on
  `board-result-<taskId>`, the **same** key the deliver-back loop uses, so the board and native paths never
  double-post — consumes the nonce, and saves the durable result document. A bad/used nonce → **401**, an unknown task
  (or the feature off) → **404**; nothing is delivered and nothing is leaked. `reply_to_task` issues a fresh nonce on
  its re-wake.

**ACL requirement:** the bot's node (`tag:grokbot`) must be allowed to reach **forge `tcp:443`** (Pi's HTTP front,
`https://forge.tail87a29.ts.net`). The updated bot routine and the tailnet-policy grant are in
[`RUNBOOK.md`](RUNBOOK.md) → *Native result callback*.

## Tools

| Tool | Purpose |
|---|---|
| `list_bots()` | List the roster bots you can delegate to: each `slug`, `name`, `purpose`, `taskHint`, and `wired`. Call before delegating. |
| `delegate_to_board({ task, bot?, needs?, labels? })` | Create a task on the session's per-project channel `work/<project-slug>` (or the fallback); result comes back in this session. Wakes a known `bot` (returns `woke`); refuses an unknown `bot` with `error` + `knownBots`. |
| `reply_to_task({ taskId, text })` | Post a follow-up reply on a task **this session delegated**, then re-wake its bot. Re-opens deliver-back so the bot's follow-up answer is forwarded back in-session, even after the task completed. Returns `{ taskId, posted, woke }`. |
| `list_board_tasks({ filter? })` | List tasks (`open` default, `all`, or a state). |
| `get_task({ id })` | One task: state, result/reason, labels, replies. |
| `claim_task({ id })` | Claim a task to work it (claim fence kept by the plugin). |
| `complete_task({ id, result? })` / `fail_task({ id, reason })` | Finish a claimed task. |
| `status()` | Enabled / URL / channel / tracked / delivered / last error. |

## Testing the deliver-back without the Grok side

Delegate a task, then in the board UI (or `vb`) claim and reply on it, then complete/fail it manually. Each reply you
post (as a different actor than the delegating session) is forwarded into the delegating session as a progress message
within a reconcile cycle (~25 s); the terminal result is delivered once when you complete/fail it.

See `/home/viperfx/board/DEPLOYMENT.md` for the board deployment and the full auth model.
