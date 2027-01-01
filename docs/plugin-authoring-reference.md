# Pi Roam plugin-authoring reference

A distilled, agent-usable reference for building Pi Roam plugins, drawn from rcarmo's
**Pi Roam architecture** book: <https://rcarmo.github.io/pi-roam-plugins/book/>
(PDF: <https://rcarmo.github.io/pi-roam-plugins/book/pi-roam-architecture.pdf>).

The book is an *architecture* reference for **Pi Roam 1.12.0** (+ Chord, Durable, pi-env 1.12.0)
built from 71 verified sources — the upstream package docs (`docs/*.md`, per-plugin `README.md`),
Chord/Durable/pi-env docs, and rcarmo's own catalogue. It is not a step-by-step tutorial; it
explains the *model* a plugin plugs into. This file is the skimmable distillation; read the book
section linked in each heading for the full text and source citations.

> Book source lives in the repo `rcarmo/pi-roam-plugins` under `book/` (`memo.md` is the canonical
> narrative; `claims.json`/`sources.json`/`figures/` feed it). To re-read, curl
> `https://rcarmo.github.io/pi-roam-plugins/book/` (single HTML page, anchors `#ia-*`, `#mx-*`, `#ag-*`, `#as-*`).

---

## The one-paragraph model

Pi Roam runs **one server per machine** (a "Pi") over a **single rooted tree of workspaces** (places:
Global → intermediate projects → leaf sessions). Places hold typed records called **things** (a kind's
instance). Callers — browser tabs, session workers — hold **capability-filtered Chord references** that
expose *only* the methods their **role** grants; trusted **server** code implements the operations.
Permissions are resolved at commit time and baked into the reference before plugin code runs, so
**kind handlers contain no permission `if`s**. A plugin ships up to **three facets** (server / browser /
worker), each bundled and sandboxed separately, communicating only over versioned contracts.

---

## How a plugin is built (the three-facet contract) · [§2.1](https://rcarmo.github.io/pi-roam-plugins/book/#mx-kernel)

A plugin is a folder with a **`plugin.json` manifest** (read *without* executing code) plus up to three
facet entrypoints, each run under a different principal in a different host:

| File | Runs where | Principal | Contributes |
|---|---|---|---|
| `server.ts` | once per Pi, in the central Node daemon | trusted server authority | kind servers, stores, HTTP routes, interface implementations |
| `web.tsx` | in each browser tab | the signed-in **person** (React 19 + Elanor) | apps, target views, session panes, chrome tokens |
| `worker.ts` | in each active session's OS process | the session's **agent:S** | harness extensions, prompt sections, Code Mode tools |

**Isolation rules that bite:**
- Facet bundles **share no live JS module instances** except host-provided packages; the build **refuses a
  second copy** of any host package. Importing another plugin's contract or a repo-local helper **copies** it
  into the consumer.
- Cross-plugin coordination happens **only** through versioned **Chord contracts**, **component tokens**,
  **registries** and **named React contexts** — whose fallback must be JSON or `undefined` (so page-lifetime
  fallbacks can't retain plugin code).
- Split **portable schemas** (`contract.ts`) from **facet/host-specific** contracts
  (`contract.server.ts` / `.worker.ts` / `.web.ts`). Private modules (`own.ts`, `store.ts`, `messages.ts`)
  are unmapped outside the plugin; cross-plugin or `src/` imports fail the build.
- **Catalogue rules:** put `@earendil-works/pi-roam` in **`peerDependencies`**. Never list host packages,
  Chord, Durable or pi-ai in `dependencies`/`optionalDependencies`; no `.npmrc`, no symlinks (for a
  *publishable* package — note our repo deliberately uses symlinks for the *local dir-source* install).

**Live reload:** Chord builds facets on demand with esbuild; **Apply** rebuilds changed bundles and their
importers and rolls out **server → workers → pages** in order. A **failed build leaves prior code active**.
Reload **preserves SQLite tables and Durable documents** but **recreates in-memory state** — so your facet
**must release listeners, timers and external refs** when old code stops. Editing base files under `src/`
or `/v1*` needs a **restart**, not a reload.

**`"default": "on" | "off"`** in the manifest decides whether the plugin loads for a fresh install; rcarmo
ships catalogue plugins **dormant (`off`)** with on-demand agent-guide topics readable even while off.

---

## Part 1 — Core model: workspaces, things, roles · [§1.1–1.4](https://rcarmo.github.io/pi-roam-plugins/book/#ia-places)

**Things & kinds** ([§1.1](https://rcarmo.github.io/pi-roam-plugins/book/#ia-places)). Every thing has **one home
workspace** (no multi-parent). A **Kind** is a versioned schema + narrow mutation methods + a tick table +
creation rules. An **Interface** (`Machine`, `ModelProvider`, `pi.secrets.vault`, `AgentTools`) is a
polymorphic contract owned by one plugin — callers use the interface, so **adding a backend needs no caller
change**. Each kind declares whether its instances are **content** (worked on in its home place) or
**configuration** (shapes the place and its descendants; shown under Settings).

**Configuration cascade** ([§1.2](https://rcarmo.github.io/pi-roam-plugins/book/#ia-effect)). Config resolves by a
walk Global→leaf. **Additive** kinds (the default, e.g. instruction records) accumulate along the path;
**Override** kinds (AGENTS.md/MCP switches, tool switches, session defaults) take the **nearest visible
instance**. Device policy can **lock** fields; locked fields refuse edits at commit.

**Roles & ticks** ([§1.3](https://rcarmo.github.io/pi-roam-plugins/book/#ia-roles)). Rungs:
`Viewer < Participant < Editor < Admin` (plus `None` to sever inheritance). A **tick** is a capability verb
(`read`, `write`, `use`, `work`, `configure`, `send`). Each kind's contract maps each tick to a minimum rung
**per party kind** (person / group / `agent:S`). Load-bearing asymmetries:
- **Agents are deliberately weaker than people.** Tool-switch and instruction edits need **Editor for people
  but Admin for agents**, so a session's own agents can't widen their own rules.
- A role inherited **through a child workspace contributes at most Participant** on an ancestor thing; a
  higher grant at/above the thing's home still applies. A kind may grant child-scoped **`here` ticks** using
  the caller's full child role (e.g. a project Editor opens a shell on a Global machine via *Use at Editor
  with here* without touching the shared host record).
- **Creator asymmetry:** a person who creates a workspace/thing gets **Admin**; `agent:S` gets **no row**
  (agents never own what they create). Granting a role to `agent:S` *outside* its session locks that session
  Private in the same commit.
- A **refused lookup reveals nothing**: missing, hidden and unauthorised targets return one identical denied
  error. **Don't leak existence** in your own handlers.

**Chord admission** ([§1.3](https://rcarmo.github.io/pi-roam-plugins/book/#ia-roles)). A reference exposes only
methods/state the caller's ticks grant, **so server kind handlers contain no permission conditionals**. On
revoke/delete mid-op: synchronous reads keep the last snapshot, new calls reject, event streams stop without
an end marker; during a transport **disconnect**, reads keep working and calls **wait** until the reference
is restored. Distinguish **disconnect (recoverable)** from **revoke (terminal)**.

**Auth perimeter** ([§1.4](https://rcarmo.github.io/pi-roam-plugins/book/#ia-auth)). HTTP server does a **Host-header
check** (DNS-rebinding guard) before any Chord/sign-in route; only loopback or a plugin-allowed name (the
seeded Public address thing) is accepted. Human sign-in (`pi.sign-in`) is **cookie-free bearer tokens**
(stored hashed). External service sign-in (`pi.auth`: model providers, OAuth MCP, Radius) is a **separate**
flow producing an **in-memory** credential that **never reaches the page** and is only persisted (encrypted
by Secrets) **after the destination plugin verifies authority**.

---

## Part 2 — Runtime, commits, machines, secrets · [§2.1–2.5](https://rcarmo.github.io/pi-roam-plugins/book/#mx-kernel)

**Two independent commit lines** ([§2.2](https://rcarmo.github.io/pi-roam-plugins/book/#mx-commit)):
- **Server `ThingsStore`** is the *sole writer* of workspace/thing/role/person tables. Every guarded write
  runs on **one serialised SQLite commit line**: check permission → check tree rules → write rows **and**
  persist lifecycle jobs (`made`/`deleted`/`workspaceGone`) in the **same transaction** → update holds before
  the reply resolves. **Lifecycle-job handlers must be idempotent** (retried with backoff after a crash).
- **Each session worker** commits its **own Durable store**: immutable transcript entries + typed JSON
  documents (`pi.agent`, `pi.provider`, `pi.live`, `pi.inbox`, `pi.usage`) + task checkpoints, **atomically**.

**Store discipline for plugins** ([§2.2–2.3](https://rcarmo.github.io/pi-roam-plugins/book/#mx-commit)):
- **One owner per datum.** Mutation methods change **only the fields they name** inside the store
  transaction, so concurrent edits can't clobber unrelated state.
- **Every ThingsStore write waits behind the previous one** — a big subtree archive **delays unrelated
  writes**. Keep **frequently-changing values out of tables that drive shared lists**; use a **dedicated
  store** for high-rate data (rcarmo.usage / rcarmo.telemetry do exactly this).
- **Schema migrations:** persisted tables, Durable docs and kind contracts **never mutate in place** — bump
  the version, supply a migration, and **test opening prior stores**. A plugin update takes **no automatic
  restore point**.

**Chord reactive primitives** ([§2.2](https://rcarmo.github.io/pi-roam-plugins/book/#mx-commit)):
`Watchable<T>` (JSON docs / derived values / reference members), `self.derive` (pure JSON over watched
sources, recomputed once per commit), `self.list` (complete small list or explicit paged window),
`useEvents` (lossy, no replay — **record state, not events, for anything that must survive a disconnect**),
chunked byte transfer (~1 MiB/chunk, resumable). A watched reader **pauses when its last follower leaves**.

**Workers & Durable tasks** ([§2.3](https://rcarmo.github.io/pi-roam-plugins/book/#mx-boundaries)):
`pi.runner` starts **one OS process per active session**; it **exits after 5 min idle** (no refs/calls/jobs).
Durable commits tool-call **intent before `execute()`**. Key rules for tool authors:
- A restart reruns an interrupted call **only if declared `replay: "safe"`**; a **replay-safe tool with
  external side effects still needs its own idempotency key**.
- For webhooks / slow jobs / child tasks, **return a sleep or wait request** (with an optional cancel
  handler) instead of blocking — this **removes the need for a live OS process**. On wake the tool reruns
  with original args + wake reason + saved checkpoint; **approval gates rerun on every wake**.

**Machines & pi-env** ([§2.3–2.4](https://rcarmo.github.io/pi-roam-plugins/book/#mx-boundaries)). A machine kind
implements the `Machine` interface; the host checks the same machine permissions before *any* backend runs.
The server shares **one connection** per machine (`MachineKeeper` via `MachineHosts`), while each worker gets
its own environment (`MachineEnvs`) and **rechecks Work on every call**. Stored SSH keys and the Radius
bearer **never enter worker memory**. The **pi-env** Rust daemon (framed protocol, ≤16 MiB frames, 5 s pings,
30 s silence ends a session) runs commands/files/HTTP on the target; a plugin can supply a **custom
transport callback** (this is exactly what `rcarmo.hydra` builds on — QUIC/Iroh). Detached `pi-env hold`
terminals **survive disconnects**.

**Secrets & model auth** ([§2.5](https://rcarmo.github.io/pi-roam-plugins/book/#mx-credentials)). One active
**vault** per Pi; Secrets stores AES-256-GCM ciphertext **bound to the owning thing**. **Workers cannot open
Secrets** — the server resolves each model request's credential and returns **in-memory authorisation**;
configurable providers check `authorize({ model, revision })` (stale on definition change → fetch + retry
once), external providers use plain `authorize({})`. `pi.shell-env` resolves `"$VAR"` / `"!command"` secrets
**per request**, never saving the resolved value.

---

## Part 3 — Harness, Code Mode, collaborative UI · [§3.1–3.4](https://rcarmo.github.io/pi-roam-plugins/book/#ag-session)

**Harness & agent tools** ([§3.1](https://rcarmo.github.io/pi-roam-plugins/book/#ag-session)). The session's agents
act as **one party `agent:S`** (Editor in their own session + roles elsewhere). Plugins add agent
capabilities two ways:
- **Acting kinds** (Markdown doc, Canvas board): install `thingTools` **even with no instance held**, so a
  creation tool can run before the object exists; each call opens its target and checks the required tick.
- **Shaping kinds** (tool switches, model providers): register `thingHarness` parts that **re-run when their
  held list or grants change**. Agents still need **Admin** to mutate switches.

**Prompt sections** ([§3.1](https://rcarmo.github.io/pi-roam-plugins/book/#ag-session)). Durable renders **keyed**
prompt sections before each request and appends a `pi.system` entry **only when a section's text or a tool's
declaration changed** (reordering unchanged entries sends nothing). **A tool-declaration change can break the
cached prefix** — minimise churn in your section/tool schemas. (rcarmo.plan's whole design is: keep system
instructions unchanged and append a checklist snapshot **only when it differs** — see Part 4.)

**Code Mode** ([§3.1](https://rcarmo.github.io/pi-roam-plugins/book/#ag-session)). Deferred tool schemas are kept
out of the initial request; a script calls `api()` to discover signatures, then calls tools. Each script
runs in a **64 MiB QuickJS Wasm VM** in its own thread; overflow **fails only that script**. `store`/`load`
keep JSON per conversation. After a restart/wake the script **reruns with the same virtual clock, UTC tz and
seeded random**, replaying recorded discovery/nested-call results by key — so a **different execution path,
changed fingerprint or expired `timeout_ms` fails the rerun**. Budgets: 10,000 output tokens (configurable),
`tools.bash()` retains ≥1 MiB.

**Subagents & peers** ([§3.2](https://rcarmo.github.io/pi-roam-plugins/book/#ag-hands)). Subagents share the
session worker (child Durable conversation); spawning needs **Code Mode**. Tools marked **`scope: "main"`**
(subagent management, peer messaging) are **stripped from every child**. Cross-session agent collaboration is
`pi.agent-to-agent` (**main agent only, never subagents**), fenced by an effective network thing at both
ends. Transcript **search** (`pi.search`) reads a derived server index **without starting idle workers**;
agents recall their own conversation via `pi.context`.

**Collaborative surfaces** ([§3.3](https://rcarmo.github.io/pi-roam-plugins/book/#ag-collab)). Shared text
(`useCollabText`/CodeMirror) uses **stable per-character IDs** so edits name characters, not positions;
pending edits render over committed text. Markdown docs (`pi.markdown-documents`, **raw HTML disabled**, ≤2
MiB) expose **exact edit replacements** (all-or-none, preserves concurrent typing) vs **whole-document write**
(can overwrite text typed since last read). Canvas boards (`pi.canvas`, ≤5,000 items). VCS review
(`pi.vcs`) anchors comments to `(path, side, line span, quoted text)`. **HTML widgets** (`pi.html-widgets`)
run in a **sandboxed opaque-origin frame** (`/x/pi.html-widgets/frame`) — **no access to sign-in, storage or
host page**; they share one JSON `pi.state` (≤1 MiB, last-write-wins per key) and message the host via
`pi.send()` (needs the viewing person's session Send).

**Page/UI host** ([§3.4](https://rcarmo.github.io/pi-roam-plugins/book/#ag-ui)). `docs/ui-extension-points.md` is
the contract for extending pages **without importing host internals**. Three mechanisms:
1. **Token replacement** — `componentOf(Token, Impl, { replaces: true })` swaps a named surface
   (`TitleBarView`, `RailFootView`, `PaneTab`, `ComposerFooterView`, `AnswerFoot`, …); you get a headless
   model *or* pre-rendered pieces + `BuiltIn` so you can wrap non-destructively.
2. **Place/kind registries** — `CodingRailSections`, `CodingRailRows`, `SessionParts`/`sidePart`,
   `ComposerParts`, `FileViewers`, `ToolCards`, `EntryRenderers`, `HomeParts`, `PiSettings`, `MentionTypes`,
   … compose entries across plugins in deterministic plugin order.
3. **In-place declarations** — `TitleBarTitle`, `TitleBarItem`, `usePhoneNavigation` project chrome controls
   for the lifetime of the mounted subtree.

Use **native Pi Roam + Elanor components** (`TitleRow`, `WorkingMark` from `/v1/web`) directly; bind colours
to **semantic CSS tokens** (`color-scheme: light dark`).

---

## Part 4 — Concrete extension blueprints · [§4.1–4.3](https://rcarmo.github.io/pi-roam-plugins/book/#as-internals)

The most practically useful part: worked examples from rcarmo's own 34-plugin catalogue, each a reusable
pattern.

- **`rcarmo.hydra` — custom machine transport.** Implements `MachineHosts` (server) + `MachineEnvs` (worker
  pool) over pi-env's transport callback. The worker **never gets** the controller socket/key/reusable
  ticket; each pi-env start asks the server broker for a **single-use grant** over a random Unix socket with
  a 10 s deadline. Pattern: *the calling worker doesn't need the authority to complete what it requests.*
- **`rcarmo.steward` (experimental) — delegated model provider.** Implements `ModelProvider`; a **private
  workspace + local worker** holds the real credentials/endpoints and the calling worker sends a scrubbed
  options object over a proxy (no `apiKey`/`headers`/`env`). Pattern: *keep privileged operations behind a
  server-side service; hand the worker only what it may use.*
- **`rcarmo.usage` / `rcarmo.telemetry` — dedicated SQLite ledgers.** High-rate counters live in their own
  `ledger.sqlite` / `usage.sqlite` (WAL, FIFO eviction), **never in ThingsStore**. Hardware sampling runs
  **transiently in memory** only while an owner has the pane visible in a foreground tab.
- **`rcarmo.plan` — update the checklist without touching system instructions.** Stores the checklist in a
  session-scoped Durable doc; a `GenerationTask.beforeRequest` hook appends a fresh snapshot entry **only
  when the rendered checklist differs** from the last visible one (or after reset/compaction). Because
  Durable already froze the request, it commits the entry *and* returns
  `{ messages: [...request.messages, snapshot] }`; after 8 competing advances it proceeds and retries next
  request. Pattern: *don't churn the cached prompt prefix.*

**Choosing a UI surface** ([§4.2](https://rcarmo.github.io/pi-roam-plugins/book/#as-ux)) — driven by *who owns the
state and how long it lives*:
- **Session side pane** (`SessionParts`/`sidePart`) — follows a conversation; mounts without starting shells
  or mutating files.
- **Workspace Thing view** (opened by UUID via `pi__things__workspace__open`) — persists independently of any
  session.
- **File viewer / path editor** — targets a canonical `(machine, path)`; agent writes need a session-local
  grant + **path-bound SHA-256 revision checks** (`shared/file-revision`) to catch stale writes.
- **Inbox / transcript / personal settings** — for structured decisions, owner approvals, per-person config
  (avoid an unnecessary pane).

**Permission layering** ([§4.2](https://rcarmo.github.io/pi-roam-plugins/book/#as-ux)): opening a pane grants **zero**
agent data access. Sharing a snapshot to the agent (`shared/send-to-agent`) is an **explicit, bounded-field**
op checked against source access **and** conversation Send. External writes **separate agent proposals from
human execution**: the agent submits a proposal and gets a **uniform acknowledgement that discloses nothing**;
a Pi owner previews the **literal** text and executes. Close tools return `{ requested: true }` — they
**acknowledge the request, not actual DOM closure**.

**Failure & replay** ([§4.3](https://rcarmo.github.io/pi-roam-plugins/book/#as-strain)). A **lost reply never proves
an external op took effect.** Replay-safety ≠ exactly-once. An interrupted non-idempotent external write
(HTTP / pi-env / Gitea comment) is **not auto-retried** — the owner/caller **inspects remote state first**.
To avoid a cross-host version gap on a contract change: **deploy the provider supporting both versions first,
update consumers in a second Apply.**

---

## CRITICAL REVIEW — how to use this book

**Most valuable**
- **Part 1 (roles/ticks/Chord admission) and Part 2.2 (commit lines + store discipline)** are the real
  payoff: they explain *why* handlers have no permission `if`s and *why* high-rate data must leave
  ThingsStore — the two mistakes most likely to bite a first plugin.
- **Part 4 blueprints** are the closest thing to a cookbook: Hydra (custom machine), Steward (private-worker
  credential isolation), usage/telemetry (dedicated stores), Plan (prompt-prefix-preserving hook). When
  building a plugin, **find the nearest blueprint and copy its shape.**
- **Part 3.4 UI extension points** is the authoritative list of *how* to attach to the browser without
  importing host internals — it maps 1:1 onto `docs/ui-extension-points.md`.
- **The failure/limits matrices (§4.3)** are a genuinely useful operational cheat-sheet (idle-worker exit,
  Code Mode heap, pi-env timers, reload drain).

**Thin or dated**
- It is an **architecture** reference, **not a tutorial**: there is **no "hello-world" plugin skeleton**, no
  `plugin.json` field list, no build/test walkthrough. For that, read the upstream package docs directly
  (`pi__docs__tools`, start `pi:pi-roam`) and copy a real folder under `plugins/`.
- **Pinned to 1.12.0.** Anything version-specific (exact limits, the "1.12.0 can turn backup off" note) may
  drift — treat numbers as indicative and verify against the live package docs.
- Part 4 describes **rcarmo's** catalogue conventions (`DESIGN.md`, `PANE-CAPABILITIES.md`, `shared/*`). They
  are good patterns but are **his** repo's conventions, not platform requirements.
- The `pi.coding.project` kind and several internals are **not exported to plugins** — the book describes
  behaviour you often can't import (a known pitfall we hit; compare the kind string as a cast, don't import).

**How it complements our existing references**
- **Pi Roam built-in docs (`pi__docs__tools`, `pi:pi-roam`):** the **authoritative, current, version-matched
  API** — field lists, method signatures, exact contracts. *Use the book for the mental model and the
  "why"; use the built-in docs for the exact API you call.* The book is literally distilled *from* these.
- **Executor app-authoring skill:** a **different runtime** — workerd-sandboxed apps (no filesystem, no
  process, no host file reads), deployed to the executor hub. Pi Roam **plugins** run *inside* the Pi with
  server/worker/browser facets and full host access. When a capability needs host files or the network in a
  sandbox-hostile way, that's an **executor app + a local proxy**, not a plugin (see our board bridge).
- **`plugins/board/RUNBOOK.md`:** a concrete, operational instance of the book's §4.2–4.3 patterns —
  server-side HTTP with a fresh owner token per call, a durable deliver-back loop (long-poll + reconcile →
  `SessionControl.send`, idempotent), and the proposal/approval split. Read the book for the pattern, the
  RUNBOOK for our wiring.

**Practical takeaways for how WE build plugins**
1. Decide the **facet** first (server vs worker vs web) — it fixes what you can reach.
2. Put **high-rate / frequently-changing state in a dedicated store**, never in a thing table that drives a
   shared list.
3. Make **every lifecycle-job and replay-safe handler idempotent**; supply **idempotency keys** for external
   writes, and **never auto-retry** an uncertain non-idempotent write.
4. **Don't churn prompt sections / tool schemas** — a declaration change breaks the cached prefix (the Plan
   hook is the reference pattern for this).
5. Extend the UI **only** through tokens / registries / in-place declarations; bind to semantic CSS tokens.
6. Isolate credentials **server-side**; hand the worker **only per-request authorisation** (Steward pattern).
7. Migrate stores by **version bump + migration + a test that opens prior stores** — there's no auto restore
   point.
