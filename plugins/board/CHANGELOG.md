# Changelog

## [0.15.0]

**A synchronous delegate-and-wait primitive, so bot delegation composes with Kurowire's "turn-end = task answer"
model.** The existing `delegate_to_board` is asynchronous: it wakes a bot and the result returns later through the
native `/result` route (an in-session message). Inside a Kurowire grid that composes badly — an agent that delegates
must end its turn to wait, but Kurowire reads a turn-end as the task's answer, so it delivers a premature "delegated,
running" answer up the chain and strands the real one. Grid agents cannot poll or sleep (no timers in the Code Mode
sandbox), so the waiting has to happen server-side.

- **`delegate_and_wait({ task, bot, timeoutMinutes? })`** (`src/wait.ts`, `worker.ts`, `server.ts`, `store.ts`,
  `contract.ts`): the synchronous sibling of `delegate_to_board`. It reuses the **whole** async delegate path (same
  task row, single-use nonce, channel, `waked_at_ms`, wake) — no forked logic — then **blocks** server-side until the
  task's result is recorded (`completed`/`failed`) or the timeout elapses, returning **inline**
  `{ taskId, state, result?, error? }`. Waiting is **event-driven**: a waiter (a promise keyed by task id) is resolved
  the instant the result route records that task's outcome, raced against a timeout timer — never a busy-poll.
- **Timeout is consistent with the async watchdog.** On timeout the task is closed out through the same idempotent
  `recordTimeout` path (`result_state='timeout'`) and the tool returns `state:'timeout'` with a clear reason — it
  **never hangs and never throws**. If the watchdog fires first, it resolves the waiter promptly. A **late result
  after a timeout is still accepted** (the nonce is never consumed by a timeout).
- **Clean grid composition.** A new `inline_wait` task flag makes the result route deliver an inline-wait task's
  outcome **inline only** — it still records the result and saves the durable doc, but skips the async in-session
  message, so a grid agent that has already returned is not re-woken. A follow-up (`reply_to_task`) clears the flag,
  so a reply is an ordinary async round again.
- **The tool-call duration cap.** Chord puts **no fixed timeout** on a live served method call ("Timeouts are host
  options; no fixed numbers in the code" — `chord/docs/design.md`), and a worker is only stopped after **five idle
  minutes**, never while it is actively awaiting an outstanding call. So there is no hard cap to design against; the
  only real limit is that a process restart loses the in-memory waiter (the async path + the watchdog then cover the
  task). The wait is therefore kept **short by default (5 min) and capped (1–15 min)** — `delegate_and_wait` is for
  **fast** bots; slow ones keep using `delegate_to_board` + the watchdog. `delegate_to_board` is unchanged.

Pure logic (the waiter registry, the timeout clamp, the result mapping, the store flag + terminal-outcome read) is
unit-tested; the live block/resolve/timeout round-trip needs the live Pi to observe end-to-end.

## [0.14.0]

**Reliability: a timeout watchdog and a bot-liveness ping.** The native board is push-only, so a bot that never POSTs
left a task `pending` forever and whatever delegated it (often a closed-room grid agent) waited indefinitely. Two
features close that gap. Both keep their pure logic unit-tested; the live sweep and the ping round-trip need the live
Pi to observe end-to-end.

- **Timeout watchdog** (`src/watchdog.ts`, `server.ts`, `store.ts`, `contract.ts`): a server-side sweep, owned by the
  server runtime's lifetime, runs once at startup and then every 60s. Any pending task that has waited past the
  configurable timeout is closed out gracefully — the store marks it with a distinct `result_state='timeout'` (stamped
  `delivered_at_ms`, surfaced to the tools/pane as a `failed` outcome with the reason *"No response from bot … within
  N minutes"*), a clear **"timed out — no result after N minutes"** message is delivered into the **origin session**
  (so a waiting caller un-blocks and can proceed), and the pane snapshot is refreshed. **Durable** (state lives in the
  store, re-checked on load) and **idempotent** (`recordTimeout` only claims a still-pending, non-dismissed task, so
  each task times out exactly once). The timeout is measured from the last (re)wake — a new `waked_at_ms` column set on
  insert and bumped on `reopenTask`, so a `reply_to_task` follow-up restarts the clock. A **late result that still
  arrives after a timeout is accepted**: the watchdog never consumes the nonce, so the result route overwrites the
  timeout outcome with the real one. New **Time out pending tasks after (minutes)** preference (default **30**;
  generous, since research bots take minutes; `0` disables the watchdog). `BoardPreference` is now **v11** (migration
  fills `taskTimeoutMinutes` with 30).
- **Bot heartbeat / ping** (`src/ping.ts`, `ping_bot` tool): a lightweight liveness check before delegating real work.
  A ping is a tiny tracked task reusing the whole delegate path, so the semantics are two-layer — the return is
  **synchronous** for `woke` (whether the bot's wake webhook accepted the doorbell), while the bot's heartbeat returns
  **asynchronously** through the native result route and is delivered into the session like any result. If no heartbeat
  comes, the watchdog times the ping task out, so the session still gets a clear notice. Secrets stay off the wire (it
  rides `wake.ts`, which never logs or returns the webhook URL/key). An unknown bot is refused with `error` +
  `knownBots` and no task, exactly like `delegate_to_board`.

## [0.13.2]

- **Completed group collapsed by default** (`board-pane.tsx` `Group`): the Completed group now starts folded (it's
  reference, not active work); Pending and Failed stay open so active and attention-needing tasks are always visible.

## [0.13.1]

- **Wake body: delivery credentials before the task text** (`src/wake.ts` `buildWakeBody`): the doorbell POSTed to a
  bot's webhook listed the (possibly large) `task` text *before* `callbackUrl` and `nonce`, so a webhook host that
  truncates a big body cut the trailing credentials — the bot got the work but had no nonce/URL to post its result
  back. Reordered so `callbackUrl` + `nonce` come first and `task` last; now only the task tail can ever be truncated,
  never the ability to reply. Reported by the `mcp-idea-scout` bot (task 13's callback URL was cut off mid-string).

## [0.13.0]

**Board pane UI polish.** The side pane was rebuilt so a card reads unmistakably as a delegated *bot task*, not a chat
message, and a push-only board no longer silts up with tasks a bot never answered. Reactive delivery is unchanged
(the dismiss action and any stale cue ride the existing snapshot push). Final visual confirmation needs the live Pi,
since the pane renders inside Pi's web UI.

- **Identity first** (`board-pane.tsx`, `board-pane.module.css`): every card now leads with the **bot** (a `SmartToy`
  glyph + name, `Unassigned` when none) and a **state badge** — Pending / Completed / Failed — drawn as *icon + word*,
  never colour alone (AA-safe in both themes). The task text is demoted to a single, clamped, secondary line, so the
  scannable anchors (bot, state, time) win the eye. Cards use Elanor semantic tokens (surface, border-edge, typography,
  radius) instead of hard-coded sizes/opacity, so they match Pi's panels.
- **Grouped, newest-first** (`src/view.ts`): tasks are bucketed into **Pending / Completed / Failed**, each heading
  carrying a count and a collapsible disclosure (all open by default) so a long Pending queue can be folded to reach
  Completed. Ordering is newest-first within every group (was oldest-first for Pending). The dead `claimed` bucket (the
  native board never had one) is gone.
- **Clear stale tasks** (`contract.ts`, `store.ts`, `server.ts`): the board is push-only, so a one-off task a bot never
  answers used to sit in Pending forever. Each card now has a **Dismiss** action and each group a **Clear**; both call
  the new owner-only `dismissTasks` service method, which **archives** (never deletes) the rows — they leave every
  board snapshot but stay in the store for history — and pushes a fresh snapshot so the list updates reactively.
- **Stale cue + auto-age** (`src/view.ts`, new `staleHours` preference, default 24): a pending task older than the
  configured hours is flagged **No reply** (a warning badge + tooltip) rather than silently lingering, so the owner
  knows it likely won't resolve and can dismiss it. `staleHours: 0` turns the cue off. History is never destroyed
  automatically. New Preferences field; `BoardPreference` is now **v10** (migration fills `staleHours` with 24).
- **Saved-document link** (`store.ts` `doc_workspace`, `src/view.ts`, `contract.ts` row schema): a completed task that
  became a durable document now shows an **Open result doc** link (focusable, via `useLinks().href`). The snapshot row
  carries the document's `docId` + `docWorkspace`; `recordDoc` stores the workspace alongside the id.
- **Richer empty & unchanged loading/stale states**: the empty state now explains what the board is *and* how to
  delegate (ask the session's agent to hand work to a roster bot), instead of a bare one-liner.
- **Sidebar fold**: the expanded mini-list drops the redundant `pending` state label, showing just the bot.

## [0.12.1]

- **Raise the native callback body cap** (`server.ts` `handleResult`): the result callback parsed the POST body with an
  8,192-byte limit, so large research briefs were rejected with HTTP 400 and had to be truncated to fit (and the
  single-use nonce allowed no second post to replace the short version). The cap is now 1 MiB, so a full result posts
  in one callback. Reported by the `last30days` bot (tasks 3/4/5/8 were crushed; task 5's 11,130-char brief fell to
  ~1,100).

## [0.12.0]

**Native-only.** The external Vercel Board is gone — the plugin's own SQLite store is now the SOLE task store, and a
delegated bot's result returns ONLY through the native `crossSite` callback. There is no `vb serve`, no owner-token
file, no token-proxy, and no executor `board` app in the loop any more.

- **Delegate is native** (`server.ts` + `src/delegate.ts`): `delegate_to_board` mints a local task id (a monotonic
  counter in `board_meta`), inserts the task row (`session`, `bot`, `text`, `channel`, `created_at`, single-use
  `native_nonce`), and wakes the bot (`src/wake.ts`) with the task text + `callbackUrl` + `nonce` in the body. **No
  HTTP to any board.** Kept: the unknown-bot guard, per-project channel resolution (now just a store/pane grouping
  label), `taskHint`, `woke`, and the strictly fail-open wake.
- **Results return through the sole native path** (`src/native.ts`): the bot POSTs `{ nonce, result | error }` to
  `POST /x/viperfx.board/result/:taskId`; the handler validates the single-use nonce, delivers into the origin session
  via `SessionControl.send`, records the outcome, saves the durable result document, and pushes a fresh pane snapshot.
  The delivery `requestId` is now round-scoped (a hash of the round's nonce), so a `reply_to_task` follow-up delivers a
  distinct message while a replay within one round is still deduplicated. `GET /x/viperfx.board/ping` is unchanged.
- **Store-backed reads** (`store.ts` + `src/view.ts`): the Board pane, `list_board_tasks`, and `get_task` all read the
  store — a task's `state` is `pending` → `completed` / `failed`, with the result snippet, bot, created-at and `isMine`
  (by delegating session). The reactive pane snapshot is refreshed on every store change (delegate, follow-up, result).
- **`reply_to_task` is a native re-wake** (`src/reply.ts`): re-wakes the bot with the follow-up text as a fresh native
  task (a fresh nonce) and re-opens the task for another delivery round. No board-thread reply.
- **Removed:** the board HTTP client (`src/client.ts`), the deliver-back reconcile / doorbell poll loop
  (`src/deliver.ts`), the owner-token reader (`src/token.ts`), board reply-forwarding, the `claim_task` /
  `complete_task` / `fail_task` tools, and the board-only preferences (`boardUrl`, `channel`, `tokenFilePath`,
  `profilePrefix`, `boardWebUrl`, `forwardReplies`). The `nativeCallback` toggle is gone — the native callback is now
  always on. `status` no longer reports a board URL / channel / last-error.
- **Preference v9** with a migration that drops the removed fields and keeps the survivors (`enabled`, `channelMode`,
  `fallbackChannel`, `wakeBots`, `grokBotDir`, `catalogFile`, `showRailFold`, `resultsAsDocuments`, `minResultChars`,
  `callbackBaseUrl`).
- **Durability trade-off:** native delivery is PUSH-ONLY — there is no board backstop or reconcile. If a bot never
  POSTs, its task stays `pending` (shown in the pane). See the RUNBOOK.
- **Tests:** dropped the board-client / deliver / token suites; added store-minted ids, native-only delegate (asserts
  no board call), store-backed `listProjectTasks`, and `reply_to_task` re-wake. All green.

## [0.11.2]

- **Fix:** the native wake body now carries the actual `task` text (not just a doorbell notification), so a bot on the native routine can do the work without any board access. Previously the task text lived only on the board, so a strictly-native bot got "no task field".

## [0.11.1]

- Add the **Native result callback** toggle to Preferences → Board (the `nativeCallback` pref existed in the contract since 0.11.0 but had no UI control).

## [0.11.0]

**Native result callback (Design A) — additive, reversible, off by default.** A new path lets an external Grok bot
POST its result **straight back to Pi** over a `crossSite` HTTP route, instead of only completing the task on the
Vercel Board. The existing board posting + deliver-back loop are **unchanged and still run**; the native path is a
parallel option behind a preference. No infrastructure is retired in this release.

- **Two `crossSite` routes on Pi's HTTP front** (`server.ts`, via the `Http` registry from
  `@earendil-works/pi-roam/v1/server` — `self.contribute(Http, { routes })`):
  - `GET /x/viperfx.board/ping` → `200 {ok:true}`, anonymous, no config read — to validate the `tag:grokbot → forge
    tcp:443` ACL and that crossSite routing works.
  - `POST /x/viperfx.board/result/:taskId` — anonymous, reads `{ nonce, result | error }`, validates the **single-use**
    nonce issued for that tracked task, and on success delivers the result into the **origin session** via the existing
    `SessionControl.send` path (idempotent `board-result-<id>`, the same id the deliver-back loop uses, so the two
    paths never double-post), then consumes the nonce and saves the durable result document. A bad/used nonce → **401**,
    an unknown task (or native off) → **404**; nothing is delivered and nothing is leaked.
- **Single-use nonce store** (`store.ts`) — `board_tasks` gains `native_nonce` / `native_nonce_used`; `setNativeNonce`,
  `nativeTaskById`, and an atomic `consumeNativeNonce`. `delegate` (and a follow-up re-wake) mint a random nonce when
  native mode is on, persist it, and send `callbackUrl` + `nonce` in the **wake body** (`src/wake.ts`).
- **Pure, injectable logic** (`src/native.ts`) — `mintNonce` / `nonceMatches` (constant-time) / `callbackUrlFor` /
  `decideNativeResult` / `processNativeResult`; unit-tested for valid-delivers-once, bad/used/unknown refusals,
  single-use, and retryable-on-send-failure.
- **Preferences → Board** gains **Native result callback** (default **off**) and **Callback base URL** (Pi's tailnet
  HTTP front, default `https://forge.tail87a29.ts.net`). `BoardConfig` gains `nativeCallback` / `callbackBaseUrl`;
  `BoardPreference` bumped to **v8** with a migration (native callback off, default front base).
- **Default off** — with `nativeCallback` false the wake body is unchanged and the mounted result route answers 404, so
  behaviour is 100% as before until the owner opts in. The board client, deliver-back loop, token file, proxy and
  executor app are **not** touched.
- **ACL requirement** — the native callback needs `tag:grokbot` allowed to reach **forge `tcp:443`** on the tailnet
  (Pi's HTTP front). See the RUNBOOK's “Native result callback” section and the updated bot routine.

## [0.10.0]

**Durable result artifacts.** When a delegated task **completes** with a substantial result, the deliver-back loop now
also saves that result as a durable **Roam Markdown document** (a project artifact), so research accumulates as real
docs instead of only chat messages. Additive — the in-session delivery message is unchanged.

- **Server-side document creation** (`server.ts`) — the document is created automatically by server code, no agent turn
  needed, via `makeThing(things, DocumentKind, { workspace, name, input: { markdown }, by })` from
  `@earendil-works/pi-roam/v1/server` + `@earendil-works/pi-roam/v1/markdown-documents`. It is made **by this plugin**
  (the agents get no row on it; the owner sees it where it lives), placed in the session's **project workspace** when it
  has one (so it accumulates as a project artifact), else in the session's own workspace.
- **One document, title `Board · <bot> · <short task> · <YYYY-MM-DD>`** (`src/doc.ts`, pure) — body is YAML frontmatter
  (`type: BoardResult`, task id, bot, channel, project, delegating session, completed-at) + an H1 + a metadata list
  with a **clickable board link** (tailnet URL + task id + channel) + the original task text + the full result + any
  thread replies.
- **Idempotent** — the created document's id is stored per task (`doc_id` column); a re-delivery or a re-pass never
  creates a second document. A create that fails sets a `doc_pending` retry flag so `undeliveredTasks` surfaces the
  task again next pass, until the document exists.
- **Fail-open** — a document-creation failure never breaks (or delays) deliver-back; the result message is still
  delivered and the document is retried.
- **Threshold** — a completed result (plus its thread replies) shorter than **`minResultChars`** characters (default
  **200**) is not turned into a document, so trivial one-line answers don't spawn docs. Failed/canceled tasks never do.
- **Preferences → Board** gains **Save results as documents** (default on), **Minimum result length for a document**,
  and **Board link URL (for documents)** (the human-facing tailnet URL, used only for the document link; the API still
  uses the Board URL). `BoardConfig` gains `resultsAsDocuments` / `minResultChars` / `boardWebUrl`; `BoardPreference`
  bumped to **v7** with a migration (result-documents on, threshold 200, the default tailnet board URL). `status` now
  reports a `documents` count.
- `plugin.json` gains `pi.markdown-documents` in `requires`.
- **Wiki filing is deliberately NOT built here** (see the RUNBOOK) — the owner's rule is that the shared wiki may be
  written only through the executor wiki tools, and the plugin server cannot call MCP. A `fileResultsToWiki` option is
  **designed as a documented future follow-up** routing through an owner-authorized agent turn (as `viperfx.dreamwiki`
  does), never a direct file write.
- Pure parts (`src/doc.ts`: the create gate, the content-length measure, the title, the link, the body builder),
  the store idempotency/retry columns, the deliver orchestration, and `resolveProjectWorkspace` are all unit-tested.
- **Needs live-Pi verification:** a completed task's result renders as a document in the Project panel artifacts; the
  document lands in the project workspace (not just the session); and `makeThing` of `DocumentKind` as a `plugin`
  source succeeds as the server root.

## [0.9.0]

An **optional coding-rail Board fold**: a quiet "Board" row in the coding sidebar showing **this project's open-task
count**, a glance you can expand to the open (ready + claimed) tasks. Read-only; off-switchable; adds no poller.

- **`CodingRailSections` contribution** (`web.tsx`, `rail.tsx`) — a body section at `order: 26` (beside the
  `viperfx.repos` Repositories section), mirroring that plugin's quiet fold line: a `task_alt` icon, the label, the
  open-task count, and a caret (`›` folded, `⌄` open). Styling in `rail.module.css` mirrors `repos.module.css`.
- **Renders only when it belongs.** It draws nothing unless the rail **root is a `pi.coding.project`** (the coding app
  is scoped to one project — resolved via `model.source.useFacts(root)`), the board is **enabled**, and the owner left
  the new `showRailFold` preference on. Fail-open: while the board is loading / unavailable, or the project has no
  session to key off, it renders nothing rather than a broken row.
- **Reuses the PR4 reactive data, no new poller/method.** It subscribes `ProjectBoard({ session })` exactly as the
  pane does — keyed off the **newest session under the project** (a session's workspace id is its session id), so the
  server resolves the same project channel and pushes the same snapshot. No new server method, no new timer.
- **Preference `showRailFold`** (default on) added to `BoardConfig`; `BoardPreference` bumped to **v6** with a
  migration defaulting it on. A toggle for it is added to the Preferences → Board section.
- **Fold state persists** per rail root via a stored page slot (`RailFoldOpen` in `contract.web.ts`), the same pattern
  `viperfx.repos` uses for its section.
- Clicking a task row is a no-op (read-only); the fold line toggles the disclosure. Count shows a dim `0` when there
  are no open tasks.
- Pure helpers (`src/rail.ts`: `pickSession`, `openTaskRows`, `openTaskCount`) are unit-tested; no server, rail model,
  or live board is touched.
- **No behaviour change** to delegate / wake / deliver-back / reply forwarding / the Board pane. `plugin.json` gains
  `pi.coding` in `requires` (needed to contribute to the coding rail).
- **Needs live-Pi verification:** the section renders in the coding rail for a third-party plugin; the rail root
  resolves to a project when the coding app is scoped to one (and to Pi otherwise, where the fold stays hidden); and
  `useFacts(root).value.kind` equals `pi.coding.project`.

## [0.8.0]

The Board pane now updates **live by server push** instead of a ~5 s poll timer: a reactive, subscribable remote the
server refreshes inside the existing deliver-back loop.

- **New read-only remote `ProjectBoard({ session })`** (`contract.ts`) with one reactive state member
  `board: ProjectTasksResult` (the same shape `listProjectTasks` returns). The server serves it with `self.follow`: a
  per-session subscriber is added to an in-memory `SnapshotHub` on activation and removed (`detach`) when the pane
  closes, and the member's value is replaced whole (`observer.advance({ ops: [["r", snapshot]] })`) whenever the
  snapshot changes. Owner-only admission, same gate as `BoardService`.
- **One poller, reused.** The deliver-back reconcile loop calls `refreshSnapshots` each cycle (and on every doorbell
  event): it polls **only the channels a pane is currently viewing** (`SnapshotHub.viewedChannels()`), lists each one
  once, and pushes the fresh snapshot to each of that channel's panes with that pane's own `isMine`. An idle Pi with
  no open pane costs nothing extra; no second/background poller was added.
- **Change-gated push.** A snapshot is pushed to a pane only when it actually changed (`sameProjectTasks` /
  `sameProjectTaskRow`), so an unchanged board sends nothing.
- **Web: subscribe, don't poll.** `board-pane.tsx` now holds `ProjectBoard({ session })` and renders its pushed value
  with no `setInterval`. It keeps holding `BoardService` to keep the preference → store sync alive **and** as a
  **poll FALLBACK**: while the reactive member is not ready (loading / unavailable / failed), it polls
  `listProjectTasks` every ~5 s so the pane always shows data; once the subscription is live the timer stops. The
  reactive hold is taken only while enabled, so toggling the Board on re-activates the subscription.
- **No behaviour change** to delegate / wake / deliver-back / reply forwarding / `reply_to_task`. `listProjectTasks`
  is unchanged (now the fallback read); the grouping/rendering in `src/view.ts` is unchanged.
- Unit tests cover the snapshot diffing and the subscribed-channel tracking + change-gated publish (`SnapshotHub`).
- **Needs live-Pi verification:** the `self.follow` member render in the pane, and that a third-party plugin's
  `host.serve` reactive `state` member reaches the pane via `useHeld(ProjectBoard, { session }, ["board"])`.

## [0.7.0]

Two-way **follow-ups** on a delegated task: reply to a bot after delegating — even after the task completed — and the
bot's follow-up answer is forwarded back into the same session.

- **New tool `reply_to_task({ taskId, text })`** (`viperfx__board__reply_to_task` → `BoardService.replyToTask`). It
  posts a reply on the task's board thread (`POST /messages { re: taskId, text }`) as the session's profile, re-wakes
  the task's bot (the slug recorded at delegate time) via its webhook, and re-opens deliver-back for the task. Returns
  `{ taskId, posted, woke }`. **Ownership-guarded** — a session may only reply to a task it delegated (the tracked
  `task → session` mapping); the re-wake is strictly **fail-open** (`woke: false` on any failure, never fails the
  reply).
- **Closes the completed-task forwarding gap.** Once a task went terminal it was marked delivered and dropped from the
  watch set, so a bot's follow-up reply posted *after* completion was never forwarded. `reply_to_task` now re-opens
  tracking via a new store method `reopenTask(taskId)`, which flags the task `follow_up_open` **without clearing its
  delivered mark**. `undeliveredTasks()` surfaces re-opened tasks again (carrying a `delivered` flag), and the
  deliver-back loop (`src/deliver.ts`) forwards only the bot's **new** replies for a re-opened terminal task — it does
  not re-deliver the result and does not re-forward replies already in the dedup set (including those seen at
  completion and the session's own follow-up). Only the bot's new answer comes back, once.
- **New board client method `replyToTask`** (`POST /messages { re, text }`, profile header, fresh owner token) and
  store methods `reopenTask` / `trackedTaskById`. Existing SQLite stores are migrated in place (an `ALTER TABLE` adds
  the `follow_up_open` column).
- **Bot routine addition** (document-only, no live bot changed): `RUNBOOK.md` → **Add a bot** now has the extended
  `board-tasks` routine step so a bot scans its recently claimed/completed task threads for an unanswered owner
  follow-up on wake and responds on-thread.
- Unit tests cover the client reply shape, `reopenTask` (re-tracks delivered, dedup set preserved, result not
  re-delivered), and the loop forwarding a new follow-up reply once on a re-opened task.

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
