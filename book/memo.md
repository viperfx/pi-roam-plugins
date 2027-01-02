---
title: Pi Roam architecture
brand: Pi Roam
subtitle: Core abstractions, runtime components and plugin extension patterns
kind: Architecture reference
edition: Version 1.12.0
audience: System architects and plugin authors
scope: "@earendil-works/pi-roam 1.12.0, Chord 1.12.0, Durable 1.12.0 and rcarmo/pi-roam-plugins"
description: How Pi Roam organises workspaces, grants access to people and agents, commits shared state and extends the browser, server and session workers.
---

<!--
Canonical source for the reference manual. Everything in the book comes from this file, claims.json,
sources.json and figures/; adding content needs no code changes. Run `make` after editing.
Directives are HTML comments, written here without their comment markers ([...] = optional):
  summary ... /summary        the one-page summary
  front ... /front            scope and reading order
  part deck="..." [tier="..."] [art=containment|commit|host|catalogue|plain] [id=...]
                              after each "# Part" heading; up to nine Parts, numbered and coloured in order
  sec deck="..." claims="C1 C2" [id=...]
                              after each "## Section" heading; ids default to the heading text
  claims: C1 C2               at the end of a summary paragraph or list item
Figures: an image alone on its line, then a caption paragraph that opens with a **bold finding**.
  ![Title](figures/name.json "kind · provenance")   a diagram scene, rendered to diagrams/name.svg
  ![Title](images/name.png "kind · provenance")     any local SVG, PNG, JPEG, WebP or GIF
  An optional "fig [id=...] [title=...] [tag=...] [claims=...] [source=...]" directive line before the image
  overrides the defaults (title = alt text, tag = image title, claims = the section's, sources = those claims cite).
Inline: [[source:lines]] cites the frozen sources (sources.json); [text](#id) is a cross-reference;
"--" outside code and tables becomes an em dash in the book.
Front matter: title, brand, subtitle, kind, edition, description (cover text) and optional short/author.
-->

<!-- summary -->

Pi Roam runs one server for a tree of workspaces. Each workspace holds typed records called things. Browser tabs and session workers use references that expose only the operations their roles permit, while trusted server plugins implement those operations. <!-- claims: C1 C2 C6 C8 C10 -->

<h3>Architectural invariants</h3>

1. **Workspaces and capability references replace per-handler ACLs.** Places nest from Global down to leaf sessions; content is used where it lives while configuration shapes descendants, and Chord omits ungranted members from every reference before plugin code runs. [Workspaces, things and interfaces](#ia-places) <!-- claims: C6 C7 C8 C9 -->
2. **Built-in features and external extensions share one three-facet contract.** Subsystem plugins compile into isolated server, browser and worker bundles over public versioned APIs and reload live without stopping the daemon. [Base daemon, facets and live reload](#mx-kernel) <!-- claims: C2 C3 C4 C16 C29 -->
3. **Server and worker stores commit atomically on separate write lines.** The server checks permissions and commits workspace changes in one SQLite transaction before publishing live frames; each worker commits transcript entries, task checkpoints and replay journals in its own store. [Chord, the World and commits](#mx-commit) <!-- claims: C19 C21 C22 C24 -->
4. **Session workers scope agent authority, credentials and prompt budgets.** A session's agents hold Editor locally while roles granted in a child workspace contribute at most Participant on ancestor things; workers receive only per-request authorisation in memory and inspect tool schemas on demand. [Session capabilities and Code Mode](#ag-session) <!-- claims: C11 C13 C28 C37 -->
5. **External plugins compose backends and collaborative views without base patches.** Catalogue plugins implement shared machine and model interfaces, move high-rate writes into dedicated stores, and let people preview outbound snapshots before approval while leaving unsaved drafts open on close requests. [Extending internals in rcarmo/pi-roam-plugins](#as-internals) <!-- claims: C45 C46 C48 C49 I1 -->

<h3>Scope and evidence</h3>

The reference describes Pi Roam 1.12.0, its companion packages and `rcarmo/pi-roam-plugins`. The claim ledger distinguishes documented behaviour from architectural inferences and excludes planned features.

<!-- /summary -->

<!-- front -->

## Scope and reading order

Pi Roam separates shared workspace state on the server from agent execution in session workers. Browser views render shared state over live Chord references and may keep local drafts while a person edits.

- **Part 1 -- Core abstractions and object model:** [workspaces and interfaces](#ia-places), [configuration cascade and policy locks](#ia-effect), [roles, ticks and sessions](#ia-roles), and [the host perimeter and sign-in flows](#ia-auth).
- **Part 2 -- Runtime components and state machines:** [the base daemon and three-facet bundles](#mx-kernel), [atomic commit pipelines in Chord and Durable](#mx-commit), [session workers, machines and `pi-env` terminals](#mx-boundaries), and [secrets, model authorisation and backup](#mx-credentials).
- **Part 3 -- Agent harness, Code Mode and UI host:** [harness assembly and Code Mode](#ag-session), [subagents, peer messaging and transcript continuity](#ag-hands), [collaborative documents, code review and sandboxed widgets](#ag-collab), and [the page host and UI extension points](#ag-ui).
- **Part 4 -- Extending Pi Roam in `rcarmo/pi-roam-plugins`:** [server and worker internals](#as-internals), [collaborative UX](#as-ux), and [architectural trade-offs](#as-strain).

| Diagram convention | Meaning across figures |
|---|---|
| Blue (`code`) | Facet bundles, active processes and sandbox isolates |
| Teal (`storage`) | Workspaces, SQLite stores and persisted logs |
| Violet (`value`) | Workspace things, contracts and typed payloads |
| Amber (`control`) | Role resolution, ticks, admission gates and callbacks |
| Green (`effect`) | Execution machines, background jobs and held PTYs |
| Coral (`error`) | Refusals, revocations and unreachable boundaries |
| Solid / dotted / dashed lines | Synchronous calls or containment / declared contracts / inheritance, wakeups or reconnects |

<!-- /front -->

# Core abstractions and object model

<!-- part id=part-model tier="CORE" art=containment deck="Workspaces, typed things, capability-filtered object references and the authentication perimeter." -->

## Workspaces, things and interfaces

<!-- sec id=ia-places deck="A single rooted workspace tree separates container hierarchy from typed records and polymorphic service contracts." claims="C6 C14 C34 C42" -->

An installation of Pi Roam, called a Pi, is one server running on a local machine named `This device`; one or more people can be owners. Global is the root of the workspace tree (exposed to agent tools as `Root`); plugin-defined intermediate workspaces such as Coding projects can contain child places, and sessions are leaves. [[overview:14-18]] [[target:64-73]] [[names:17-20]]

Domain objects live inside those places as things: records of a plugin-declared `Kind` with a typed ID, such as a Markdown document or an SSH machine. Each thing has one home workspace without multi-parent links. Descendants can see things from above unless the path hides them; content is used where it lives, while configuration also shapes descendants. [[overview:22-28]] [[target:64-73]]

Interchangeable backends implement a shared `thingInterface` owned by one contract plugin. A caller uses the interface without importing the concrete kind, so adding another implementation requires no caller changes. [[machines:10-32]] [[secrets:10-16]] [[providers:9-24]] [[harness:448-456]] [[catreadme:63]]

| Abstraction | Role in the object model | Runtime owner and examples |
|---|---|---|
| Workspace (place) | Node in the single hierarchy: Global, intermediate project, or leaf session | `ThingsStore` workspace table (separate from things) |
| Workspace kind | Template defining child rules, default app (`opensWith`) and fixed starter things | Plugin contract + `workspaceServer` |
| Thing | Single-home instance of a kind, visible downward unless hidden | `ThingsStore` things table + kind store |
| Kind | Versioned schema, narrow mutation methods, tick table and creation rules | Plugin `contract.ts` + `server.ts` |
| Interface | Polymorphic contract shared across concrete kinds | `Machine`, `ModelProvider`, `pi.secrets.vault`, `AgentTools` |
| Party | Principal capable of holding a role: person, group, or session agents (`agent:S`) | `ThingsStore` role rows |
| Role rung | `Viewer`, `Participant`, `Editor`, `Admin`, or `None` to sever inheritance | Set on a place or individual thing |
| Tick | Named capability verb (`read`, `write`, `use`, `work`, `configure`, `send`) | Computed into an `Answer` by `World` |
| Admitted reference | Live handle exposing only the methods and data granted by the caller's ticks | Chord runtime on server, tab or worker |
| App and view | Full-page frame (`CodingApp`) or target view and session `sidePart` | Views render shared state and may keep local drafts |

A view holds a live reference to the object it displays. The server owns the shared record; the view can retain a local draft while a person edits it, and shared naming rules keep vocabulary consistent across contracts, UI labels and agent tools. [[names:17-20]] [[names:51-90]] [[apps:5-18]]

<!-- fig id=fig-ia title="Data model and object architecture" tag="source-derived · object model" source="target names machines apps" claims="C6 C14 C34 C42" -->
![Data model and object architecture](figures/ia.json)

**A thing has one home workspace.** Its kind determines which interfaces it implements, and the caller's role determines which members the reference exposes.

## Configuration cascade and policy locks

<!-- sec id=ia-effect deck="Content is worked on in its home workspace while configuration propagates downward under commit-checked file locks." claims="C7 C31 C33" -->

Every kind declares whether its instances represent content or configuration. Content things stay in their home workspace, where people and agents work on them. Configuration things shape their workspace and its descendants and surface under Settings. Machines inherit sharing rules from their workspace. [[overview:20-28]] [[plugins:279-290]] [[machines:12]]

Some configuration kinds combine values from every workspace on the path; for others, the nearest visible instance wins:

- Additive kinds (the default), such as workspace instruction records, accumulate all applicable records from Global down to the leaf session in ancestor-to-child order; any child place can silence a specific inherited item with `Disable here`. [[plugins:279-283]]
- Override kinds permit at most one instance per workspace, including the `AGENTS.md` and MCP file switches, tool switches and session defaults. The nearest unhidden instance along the path wins; `Override here` clones the active ancestor values into a local copy for editing, whereas `Disable here` suppresses the entire kind for that subtree without falling back to higher ancestors. Kinds that only seed child places, such as session defaults, reject creation inside leaf sessions. [[plugins:279-285]] [[harness:448-456]] [[mcp:108-109]]

For each field on a seeded Global thing, device policy takes precedence over the Pi's configuration file (session defaults accept values without locks). The server applies an unlocked file value when that field changes in the file. A later edit stands until that field changes in the file; a locked field refuses the edit. [[target:1180-1192]] [[target:1214-1219]] [[target:1229-1244]]

Per-kind pushers apply file values one field at a time in order, so a reloaded plugin cannot overwrite a person's later edit. A push still unanswered a minute after its pusher ends is cancelled and sent again. [[things:254-260]]

`ThingsStore` checks active field locks inside every write commit, gates newly registered kinds behind locks before serving their first answer, and withholds `World` answers altogether for things the policy blocks or disallowed `pi.mcp.server` addresses. Turning off a file switch or losing the hold while a lock takes effect withdraws the affected MCP servers immediately; reconciliation restarts those the resulting configuration permits. [[target:1229-1234]] [[target:10695-10713]] [[things:249-263]] [[mcp:126-140]]

| Layer | Platform paths | Ownership and lock rule |
|---|---|---|
| `admin` (device policy) | Linux: `/etc/pi/<name>`, `<stem>.d/*.json`; macOS: `/Library/Application Support/Pi/<name>`, `<stem>.d/*.json`, `com.earendil.pi` (`Policy`); Windows: `HKLM\SOFTWARE\Policies\Pi` (`Policy`) | Root-owned on Linux (macOS also permits `admin` group), not writable by others; outranks `pi` field by field and may lock fields |
| `pi` (instance config) | `~/.config/pi/server/<name>/` (or `--dir` folder) on Linux, macOS and Windows | Server user or root owned; applies unlocked values when a field changes and may set instance locks |

<!-- fig id=fig-effect title="Configuration cascade and policy precedence" tag="source-derived · cascade rules" source="overview plugins target things mcp" claims="C7 C31 C33" -->
![Configuration cascade and policy precedence](figures/effect.json)

**A session's configuration comes from a walk from Global to the leaf.** Additive kinds combine along the path, override kinds take the nearest visible instance, and locked device-policy fields reject conflicting writes at commit.

## Parties, roles, ticks and sessions

<!-- sec id=ia-roles deck="A caller's role determines which operations a reference exposes across workspaces, inherited things and sessions." claims="C8 C9 C10 C11 C12 C26 C35 C36 C53" -->

An Admin assigns roles to people, groups and session agents at a workspace or on an individual thing. Each kind's contract maps its capability verbs ("ticks" such as `read`, `write` or `configure`) to the minimum rung required per party kind. Tool-switch and instruction edits require Editor for people and Admin for agents so a session's own agents cannot widen their rules; when a tool call fails for lack of a role that elevation could supply, `pi.harness` returns a refusal naming the missing capability and `pi__things__workspace__ask_elevation`. [[overview:30-35]] [[target:70-72]] [[target:5051-5068]] [[plugins:536-539]] [[harness:148-152]]

An Admin row or live elevation anywhere on the ancestor path wins, including across `Private` and `None`. Rows from above a `Private` workspace otherwise stop at it. Elsewhere on the path, the nearest direct row takes precedence over more distant groups, while a nearer group can raise a direct row without lowering it; among eligible groups alone, the nearest workspace decides and the highest role there wins. [[target:4979-5016]] [[target:5111-5140]]

A party with no role at a child workspace gets nothing through it, and a `None` row on the thing blocks access through descendants unless an overriding Admin grant applies. Otherwise, a role inherited through a child workspace contributes at most Participant on an ancestor's thing, while a higher grant on the thing or at or above its home workspace still applies. A kind may also grant specific `here` ticks using the caller's full role in the child: a project Editor with no Global grant can open interactive shells on a Global machine (`Use` at Editor with `here`) without changing the shared host record. [[target:5017-5050]] [[machines:10-21]]

| Resolution or boundary case | Stored rows and workspace flags | Effective outcome | Security invariant preserved |
|---|---|---|---|
| Direct row vs farther group | `(Project, Group, Editor)` + `(Session, Person, Viewer)` | `Viewer` in `Session` | Explicit per-person downgrade overrides ancestor group membership |
| Direct row vs nearer group | `(Project, Person, Editor)` + `(Session, Group, Viewer)` or `None` | `Editor` in `Session` | Group changes below a direct grant can raise access, never lower it |
| Group-only precedence | `(Project, GroupA, Editor)` + `(Session, GroupB, Viewer)`, no direct row | `Viewer` in `Session` | Without a direct row, the nearest workspace with an active group decides |
| Person `None` vs child group | `(Project, Person, None)` + `(Session, Group, Editor)` | `none` in `Project` and `Session` | Removing a person at a place blocks group re-entry below unless a nearer direct row restores them |
| `Private` boundary | `(Project, Person, Editor)`, `Session` marked `Private` | `none` (ancestor `Admin` still `Admin`) | Private workspaces stop inherited non-Admin access while preserving Admin oversight |
| Ancestor thing + `here` tick | Global `Machine` (`Use` at `Editor` with `here`), caller `Editor` at `Project` only | `Participant` on record + `Use` at `Project` | Child role contributes at most `Participant` on the ancestor record while granting child-scoped `here` ticks |
| Creator role asymmetry | Person creates workspace or thing vs `agent:S` creates either | Person gets `Admin`; `agent:S` gets no row | Agents gain no permanent ownership over resources they create |
| External grant to `agent:S` | Role row or elevation granted to `agent:S` outside `S` | `S` locked `Private` (`staysPrivate`) in same commit | Stops inherited non-Admin access while agents can act elsewhere; removing the grant does not reopen `S` |
| Workspace `Admin` elevation | `ask_elevation` approved at workspace (`drop_elevation` ends early) | `Admin` until withdrawal or optional `until` expiry | Previous role applies afterwards; `ThingsStore` deletes expired grants in a store transaction |

`World` memoises `roleAt` per place and commit; changing a row at workspace `P` invalidates only affected parties' cached entries under `P` and re-admits only holders whose effective rung changed. [[target:5169-5174]]

A refused lookup reveals nothing about whether the target exists. Location lookups, admissions and watched lists return one identical `denied` error across missing, hidden and unauthorised targets; provenance fields expose only workspace IDs on the caller's path, and `agent:S` is named only for callers present in `S`. Callers can preview who would lose access before moving a workspace or toggling `Private` via `preview_move` and `preview_private`. [[things:235-248]] [[target:1726-1776]]

Chord exposes only the methods and state the caller's ticks grant, so server kind handlers contain no permission conditionals. When access is revoked or a target is deleted mid-operation, synchronous reads keep the last snapshot, new method calls reject, and event streams stop without an end marker; while a transport link is down, reads keep working and calls wait until Chord holds the reference again. [[target:75-92]] [[plugins:482-485]] [[plugins:733-745]] [[chord:20-42]]

Creating a session writes its leaf workspace, its agents' Editor row and one fixed `pi.sessions.agent` record in one commit. An omitted location uses the nearest usable session preset, or tries a scratch folder on `This device` when available; an explicit `null` requests that scratch folder, and a session can also start without a location. The server creates a required scratch folder before committing, and failure to create it aborts the operation. [[sessions:29-51]]

The sidebar reads session status from server SQLite without starting a worker. Worker reports write only the observed columns, so they never overwrite a model or location choice; the server orders reports by the worker's Chord incarnation and a server-kept sequence number. The agent record's permissions separate human control (`send` and `stop` admit people at Participant) from agent self-management (`spawn` admits agents at Editor). [[sessions:54-90]] [[sessions:230-235]]

<!-- fig id=fig-authority title="Reference admission and hold state machine" tag="source-derived · admission & state machine" source="target plugins machines sessions chord" claims="C8 C9 C10 C11 C21 C26 C36 C53" -->
![Reference admission and hold state machine](figures/authority.json)

**A disconnected reference can recover; a revoked reference cannot.** During a disconnect, calls wait for Chord to restore the reference; after revocation, new calls fail while synchronous reads keep the last snapshot.

## Authentication, host perimeter and external sign-in

<!-- sec id=ia-auth deck="Host-header checks, cookie-free bearer sign-ins and in-memory OAuth flows separate human admission from stored credentials." claims="C51 C52" -->

Before any Chord link or sign-in route runs, Pi Roam's HTTP server checks the `Host` header to guard against DNS rebinding. Requests whose `Host` matches neither loopback nor a plugin-allowed name -- stored in the seeded `Public address` thing or admitted until `pi-roam stop` via `--public-host` -- are rejected, and changes to the stored list apply on the next request. A reverse proxy must forward an allowed hostname while the deployment supplies TLS, DNS and forwarding separately; the first configured hostname anchors HTTPS invite and copy-link URLs unless an active relay ranks first. [[pubaddr:3-22]]

Human authentication (`pi.sign-in`, required at startup) binds each browser or native shell to a `Person` party without setting HTTP cookies. The server displays each sign-in token once and stores only its hash, expiring sign-ins unused for 400 days. Signing out closes connections for that tab's sign-in immediately; owners can end every sign-in for a non-owner, and removing a person ends all of that person's sign-ins. A self-service device link opens at a configured host or the page's loopback address; a relayed page without a configured host cannot obtain one. [[signin:3-25]] [[signin:54-79]] [[target:4926-4953]] [[target:6531-6531]]

| Admission channel | Route or registry | Issuer and transport scope | Lifetime and consumption | Identity and role effect |
|---|---|---|---|---|
| Owner link | `/_pi-roam/sign-in/owner/` | Local OS user via data-directory socket (`pi-roam`, `owner-link`) | 10 minutes, single-use; minting a new link invalidates the prior one | Signs in the installation owner (`Admin` at Global), whichever person the browser was signed in as |
| Device link | `/_pi-roam/sign-in/link/` | Signed-in person only (`MySignIns.linkDevice`); refused to workers and server code | 10 minutes, single-use, one live link per person; direct host or loopback (unavailable on hostless relays) | Binds one additional browser or device to the same `Person` |
| Invite link | `/_pi-roam/invite/` | Workspace or thing `Admin` (`Share`); direct host or active relay | Optional expiry; single-use spent after sign-in succeeds (retries keep the newcomer); anonymous reusable redemptions create a new `Person` | Grants the specified role and optional group membership to a newcomer or an existing signed-in `Person` |
| Relayed identity | `SignInProviders` / `RelayedIdentities` | Upstream relay (`pi.radius`) verifying caller identity | Bound to active relay sign-in; token must match verified identity | Admits the owner or a `Person` with access through a role on this Pi or an invitation; tells others whom to ask |

The server puts a small signed-out script in every page's HTML because no plugin bundle runs before sign-in. Inside a macOS, Windows or Radius shell, the script notifies the host that the page is signed out; the host signs the person back in, and a host-managed page omits its own Sign out control. [[hostbridge:8-20]]

`pi.auth` runs sign-ins to external services -- model providers, OAuth MCP servers and Radius -- separately from a person's sign-in to Pi. Target plugins register flows keyed by kind for browser OAuth, device codes or masked keys; browser OAuth verifies returns at the public callback (or by state when a remote user pastes a loopback redirect), producing an in-memory credential that never reaches the page. [[auth:7-21]] [[auth:28-39]] [[auth:48-61]] [[target:3188-3189]] [[target:3222-3241]]

Adopting a completed credential checks the person, flow and expected destination binding: creation forms require a sign-in started in that form, whereas re-authenticating an existing thing starts behind that thing's sign-in permission. A mismatch leaves the credential available, while taking it spends the attempt even if saving fails; once the destination plugin verifies authority, `Secrets` encrypts the credential in its own store with the active vault key, bound to the owning thing. [[auth:11-14]] [[auth:22-23]] [[auth:50-68]] [[target:3195-3220]] [[target:6122-6129]] [[secrets:20-21]]

| External auth stage | Server state and scope | Security and failure boundary |
|---|---|---|
| Flow start (`SignInForm` / `SignInPress`) | One 10-minute attempt per person in server memory | Starting another attempt cancels the running one and drops any unclaimed credential; existing things check sign-in permission first |
| Callback (`/x/pi.auth/callback` or paste) | Public callback checks state, origin and path; pasted loopback URL checks state in the flow | Script-free callback page; raw upstream provider errors are mapped except on flows whose messages are written for people |
| Awaiting use (`started-here` on Make) | Held in server memory for up to 15 minutes; never sent to the page | Checks person, flow and destination binding (mismatch leaves credential in place; taking spends it); discarded on cancel, restart or flow/Auth reload |
| Saving the credential (`saveSignInCredential`) | Adopting plugin authorises destination and verifies Make, Edit or owner authority | `Secrets` encrypts the credential in its own store with the active vault's AES-256-GCM key, bound to the owning thing |

<!-- fig id=fig-auth title="Host perimeter, human sign-in channels and external OAuth handoff" tag="source-derived · perimeter & auth flows" source="pubaddr signin auth target secrets radius" claims="C51 C52" -->
![Host perimeter, human sign-in channels and external OAuth handoff](figures/auth.json)

**Signing in to Pi and signing in to an external service establish different rights.** A Pi sign-in identifies a person after `Host` verification; an external sign-in produces an in-memory credential that `Secrets` stores encrypted only after the destination plugin checks access.

# Runtime components and state machines

<!-- part id=part-machinery tier="INFRA" art=commit deck="Process boundaries, three-facet plugin loading, Chord and Durable commit pipelines, machine backends and server-side secret storage with request-scoped authorisation." -->

## Base daemon, facets and live reload

<!-- sec id=mx-kernel deck="The base server loads built-in and external plugins into isolated server, browser and worker bundles that reload live." claims="C1 C2 C3 C4 C5 C16 C29 C30 C54 C55" -->

The base server manages transport, shared workspace state, session worker processes and plugin loading. Built-in and external plugins contribute code to the server, the browser and the session worker over the same versioned public API; each host runs that code under a distinct principal, so a plugin's choice of facet determines which data and operations it can reach. [[readme:3-11]] [[overview:14-18]] [[pkg:14-40]] [[runner:9-11]] [[target:9568-9586]]

Pi Roam reads each `plugin.json` manifest without running plugin code. Chord builds the required facets on demand with `esbuild`, while file watchers mark edits and `Apply` rebuilds changed bundles and affected importers: [[plugins:61-61]] [[plugins:206-208]] [[target:9543-9552]] [[chord:4081-4085]] [[chord:4112-4119]]

- `server.ts` runs once per Pi inside the central Node daemon with trusted server authority, registering kind servers, stores and routes. [[plugins:5-28]]
- `web.tsx` runs inside each connected browser tab as the signed-in person on React 19 and Elanor, contributing apps, target views, session panes and chrome tokens. [[plugins:18-28]] [[pkg:145-163]]
- `worker.ts` runs inside each active session's OS process under that session's `agent:S` party, contributing harness extensions, prompt sections and Code Mode tools. [[plugins:18-28]] [[runner:9-11]]

Plugin bundles share no live JavaScript module instances outside host-provided packages, and the build refuses a second copy of any host package. Importing another plugin's contract or a repository-local helper copies that module into the consumer; because each facet build bundles everything its imports reach, plugins separate portable schemas from host-specific contracts. Cross-plugin coordination happens only through versioned Chord contracts, component tokens, registries and named React contexts, whose fallback must be JSON data or `undefined` so the page-lifetime fallback cannot retain plugin code. [[plugins:169-225]] [[page:20-26]]

| Plugin boundary | Files or packages | Isolation and coupling rule |
|---|---|---|
| Portable & facet contracts | `contract.ts`; `contract.server.ts`, `.worker.ts`, `.web.ts` | Shared contract holds portable declarations; facet contracts publish APIs and helpers for that host only |
| Private plugin modules | `own.ts`, `own.<facet>.ts`, `store.ts`, `messages.ts` | Unmapped outside the plugin; built-in boundary tests refuse cross-plugin or `src/` paths, and external paths outside the root fail the build |
| Host-provided packages | `react`, `react-dom`, `@base-ui/react` exports, `@earendil-works/elanor-*`, `marked`, `/v1*` | Supplied once by the host; plugins use Pi Roam's public `/v1*` APIs without importing Chord directly |
| Catalogue package rules | `@earendil-works/pi-roam` in `peerDependencies` | Catalogue rules forbid listing host packages, Chord, Durable or `pi-ai` in `dependencies` or `optionalDependencies`, and forbid `.npmrc` files or symlinks |

Plugins come from shipped built-in directories, owner plugin folders and external plugin sources (npm packages, Git repositories or local folders). Owners manage sources through Settings or the local command line, whereas session agents use separately enabled tools that check `Work` on `This device` on every call. [[plugins:40-44]] [[control:18-28]] [[control:99-108]] [[target:9695-9705]] [[catrules:28-31]] [[plugins:150-163]] [[plugins:186-198]] [[install:1-7]]

| Plugin origin | Precedence and mutability | Startup and update rule |
|---|---|---|
| Shipped built-ins (44 folders) | Six base plugins are required; `pi.backup` stays on unless device policy denies it | Required server failures stop startup; optional built-ins toggle live without restarting |
| Device policy sources | Highest source-key precedence (`admin`); read-only in UI and CLI | Policy-sourced plugins join the required set; policy can also exclude owner folders or deny plugins |
| Instance `pi.json` sources | Middle source-key precedence (`plugins.sources`) | Followed live across generations; `plugins.on` and `plugins.off` lock UI switches |
| App source list | Lowest source-key precedence; managed by owners or agents with `Work` on `This device` | Optional unless a required plugin requires it; unless turned off via `plugins.updateChecks`, startup and daily checks inspect tracked sources without installing |
| Owner plugin folders | Separate discovery roots (the Pi's folder, then `~/.config/pi/plugins`) | Discovered directly outside source-key merging unless excluded by device policy |

Pi Roam previews a source without executing plugin code or installing dependencies. Fetched packages use a staged copy under `<data>/plugin-copies/`, while local folder sources link to their folder; installation checks the `@earendil-works/pi-roam` peer range (refusing mismatches and warning when absent), installs dependencies and rechecks plugin selection before publishing. [[target:9686-9728]]

A failed optional plugin is reported and omitted. Failed required discovery or a failed required server facet prevents startup, whereas a failed required worker facet stops workers from starting without stopping the server. If first selection or loading fails while provisional source copies (device-policy installs or pending updates) are linked, the server marks those copies `loadFailed`. The next startup skips the failed request and uses the earlier copy when one exists, or refuses startup when a policy source has no fallback. [[plugins:28-38]] [[target:9568-9599]] [[target:9768-9787]]

A plugin switch or `Apply` runs through one ordering queue and rolls out to the server, running session workers and connected pages in that order (switching a plugin off leaves it unbuilt and unloaded). Existing calls may finish on the old code until `reloadDrainTimeout`, after which still-running calls end as `released`; a committed switch not yet delivered to every host stays `owed` and can be retried, while a failed build leaves the prior code and stylesheet active. To avoid a version gap across hosts, a cross-host contract change deploys the provider first with support for both contract versions and updates consumers in a second `Apply`. [[plugins:206-208]] [[target:9608-9615]] [[chord:4048-4074]]

A plugin reload preserves tables and documents while recreating in-memory writable state; when the client reloads changed plugin scripts, Pi Roam remounts the page at the end of that client reload. Plugins must release listeners, timers and external references when their old code stops: normally only the current and previous generations stay in memory, though slow successors across two consecutive client reloads can temporarily hold one extra generation. [[plugins:698-716]] [[page:445-456]] [[chord:4068-4074]]

When base files under `src/` or `/v1*` change on disk, `Apply` reports that a restart is needed without rebuilding: existing sessions continue, newly forked workers exit immediately, and the agent `restart` tool (main agent only) requires a supervisor and fresh build outputs. [[control:31-42]] [[runner:19-22]] [[chord:4075-4075]]

Persisted SQLite tables, Durable documents and kind contracts never mutate in place: every schema edit increments its version, supplies a migration and tests opening prior stores. [[plugins:617-621]] [[data:3-8]]

<!-- fig id=fig-components title="Runtime process topology and credential boundaries" tag="source-derived · runtime topology" source="readme plugins runner target harness secrets providers radius machines terminals" claims="C1 C13 C14 C16 C17 C18 C24" -->
![Runtime process topology and credential boundaries](figures/components.json)

**Shared workspace state and vault keys stay on the server while each active session worker owns its Durable log.** Machine backends provide file and command access, and each machine's `pi-env` daemon keeps persistent terminals running across disconnects and restarts.

## Chord, the World and commits

<!-- sec id=mx-commit deck="Chord routes references between hosts while the server and each session worker commit their own state before publishing changes." claims="C19 C20 C21 C22 C25 C27 C56 C57 C58" -->

Chord provides object activation, RPC routing and reactive state across three host roles: one addressable `server`, many addressable `worker` processes started on demand, and non-addressable `client` browsers or terminals. Clients serve only local types, and the server stamps every remote call they make with the link's authenticated principal. Clients reach session workers through the server; Chord also supports worker-to-worker relaying, though Pi Roam's session route refuses a worker's hold on another session's worker. [[chord:20-42]] [[chord:83-113]] [[sessions:170-171]]

The caller computes a typed `hostAddress` from the target parameters, the server relays the hold by that address without loading the contract, and the provider rechecks the address against its own contract before serving the hold (leaving the reference waiting on a version mismatch). Eligible references on one host share a remote hold when their contract, address, parameters and caller identity match; each reference keeps its own lifetime and calls, and the final release ends the hold. [[chord:114-162]] [[chord:1548-1566]]

A relay assigns each downstream origin a unique number, decodes the envelope, substitutes that number and forwards the payload without interpreting it. When a provider announces a call window on an untrusted link, the relay queues each origin's calls past that window in arrival order (first in, first out) so a new call never overtakes its origin's queue. If a hold enters `loading`, unsent queued calls fail as `unavailable` because they hold old method indexes, while already forwarded calls stay in flight. To prevent stale replies from crossing a re-admitted hold after a route denial, the relay sends an ordered `ping` to the final provider and forwards the re-hold only after the matching `pong`. [[chord:598-656]]

A provider can share expensive resources such as SQLite connections, file watchers and Durable handles through a trusted local object while separate remote views expose only what each principal may use. Reference getters (`host.get` and `ctx.get`) wait up to 60 seconds by default until the target is live and hydrated across transient or waiting states, rejecting immediately only when broken or denied; `host.hold` returns immediately and tracks state across disconnects. [[chord:1368-1418]]

A watch follows a value as its owner changes it, and a derived value (`self.derive`) computes pure JSON from one or more watched sources. Chord marks affected derived values during the commit and recomputes them before publishing changes, so a subscriber receives one consistent update even when several inputs change together. Unused derived values wait until their next read, and a watched reader pauses when its last follower leaves and reads its arguments again when demand returns. State updates describe how to reach the latest value, whereas events deliver transient messages such as cursor movements that a disconnected subscriber can miss; plugins needing recovery after a disconnect record state instead. [[chord:2958-2972]] [[chord:3055-3106]] [[chord:3180-3193]] [[chord:4979-4996]] [[plugins:627-628]] [[plugins:669-673]] [[plugins:698-699]]

| Chord primitive | Behaviour and notification contract | Lifecycle and demand rule |
|---|---|---|
| `Watchable<T>` | JSON documents, derived values, reference members and Durable views; value callbacks include JSON value, change operations and retirement flag | Waits through initial failures while followed; recoverable failures notify subscribers without closing the watch |
| Derived value (`self.derive`) | Synchronous pure computation over watched sources | Marked dirty during commit and recomputed before publication so subscribers observe one update per commit |
| `NativeWatchable<T>` | In-process `self.writable` state and composed registries compared by `!==` | A registry that loses its value sends one `failed` call; `self.writable` values start over on reload |
| Watched list (`self.list`) | Supplies a complete small list or an explicitly paged index window without hidden row caps | Runs only while followed; pauses when its last follower leaves and re-evaluates arguments when demand returns |
| `Events` (`useEvents`) | Lossy JSON messages over object links without replay | Subscribed while mounted; clients can send high-rate inputs back as calls through a latest-only outbox |
| Chunked byte transfer | Object-implemented `begin`, `append`, `finish` and `read` methods (~1 MiB per chunk) | Awaited `append` provides backpressure; interrupted uploads resume from the stored offset, and unfinished uploads expire |

<!-- fig id=fig-chord title="Chord host routing, per-origin relay queues and shared-store activation" tag="source-derived · host routing & reactive state" source="chord sessions plugins" claims="C21 C27 C56 C58" -->
![Chord host routing, per-origin relay queues and shared-store activation](figures/chord.json)

**A host can share a remote reference without sharing authority.** The relay routes holds by typed address under per-origin call queues, while the provider exposes a separate view for each principal and pauses watched readers when their last follower leaves.

On the server, `ThingsStore` is the sole writer of workspace, thing, role, person and read-mark tables, while `World` maintains live rows in memory and keeps role answers memoised per place and commit. Every guarded write executes along one serialised SQLite commit line: [[things:20-42]] [[target:5172-5174]]

1. In the commit step, `ThingsStore` checks the caller's permission (none for server code) and then the tree rules using the state current at commit; a refused caller gets one uniform `denied` error, while a structural violation gets its own refusal. [[things:34-35]] [[things:232-240]] [[target:1735-1742]]
2. Admitted mutations write row changes and persist lifecycle jobs (`made`, `deleted`, `workspaceGone`) in the same SQLite transaction; because the store retries unfinished jobs with backoff after a crash, their handlers must be safe to run again. [[things:20-42]] [[things:235-246]]
3. Before the write resolves, `World` updates every changed hold and watched list on the server, and the answering host and relay send pending state before the reply so the caller observes its own write immediately while other clients receive updates over their own links. [[things:241-242]] [[chord:540-548]] [[chord:665-670]]

Each session worker uses a separate Durable commit line backed by its own store. A single commit atomically appends immutable transcript entries, updates typed JSON documents and saves task checkpoints, exposing nothing to readers before storage. [[durable:94-114]] [[debug:18-20]]

| Mechanism | Contract or record | Guarantee |
|---|---|---|
| Transcript entries | `pi.user`, `pi.assistant`, `pi.tool-result`, `pi.system`, `pi.reset` (plus plugin entries) | Immutable append-only log; active model requests read from the newest `pi.reset` onward |
| Conversation documents | `pi.agent`, `pi.provider`, `pi.live`, `pi.inbox`, `pi.usage` | Typed JSON state committed beside entries for model choices, provider session ID, running tasks, queued input and spend |
| Durable tasks | `pi.generation` owning child `pi.tool` tasks (plus plugin tasks) | Checkpointed state machines that resume unfinished turns and nested calls across worker restarts |
| Optional telemetry | Spans: `pi.durable.submit`, `pi.durable.phase`; events: `pi.durable.entry`, `pi.durable.submission`, `pi.durable.checkpoint`, `pi.durable.replay`; categories: `task_faulted`, `task_failed`, `task_orphaned` | Control-metadata spans; optional `trace` carriers persist in submission and task JSON so reopened work can continue the original trace |
| `Session Info` (`pi.debug`) | `Overview`, `Trace`, `Prompt`, `Context`, `Tasks`, `Data` tabs (`Configure` tick) | Read-only worker inspector reading Durable records directly without requiring an external telemetry exporter |

Telemetry and trace propagation are optional (no-ops when no adapter is configured). Each phase span covers one run or abort phase and its decision commit -- never a subsequent sleep or restart -- with span attributes limited to IDs and control metadata, though failed-phase diagnostic messages (truncated to 500 characters) can contain caller content. When propagation is enabled, opaque `trace` carriers stored in submission and task JSON restore the originating trace (or start at the adapter root when absent), marking the first invocation of a reopened task with `resumed: true`. [[durable:68-93]]

Operators inspect live or historical worker records through `pi.debug`'s read-only `Session Info` side pane (requiring session Editor), which starts and holds the worker while open. The `Trace` tab places prompt changes beside model calls, nested script calls, input tokens and the cached portion of each request -- helping operators identify possible cache breaks -- while the `Prompt` tab replays committed `pi.system` entries as sent. [[debug:7-50]]

A plugin's store follows the same commit discipline: one owner per datum, and mutation methods that change only the fields they name inside the store transaction so concurrent edits cannot overwrite unrelated state. Every write to `ThingsStore` waits behind the previous one, so archiving a large subtree delays unrelated writes; plugins keep frequently changing values outside tables that drive shared lists. [[things:300-305]] [[plugins:306-312]] [[plugins:626-626]]

<!-- fig id=fig-commit title="Atomic commit pipelines on server and worker" tag="source-derived · commit pipelines" source="things target chord durable" claims="C19 C21 C22" -->
![Atomic commit pipelines on server and worker](figures/commit.json)

**The server and each worker commit independently.** The server checks authority before changing workspace records, while a worker stores transcript entries, documents and task checkpoints together so recovery starts from committed state.

## Workers, Durable tasks, machines and terminals

<!-- sec id=mx-boundaries deck="A worker can stop without losing committed work or terminating an open shell." claims="C14 C15 C17 C18 C23 C24 C59 C60" -->

`pi.runner` starts one OS worker process per active session inside its own process group (killing start attempts that exceed 60 seconds) and serialises transitions so two workers for one session never overlap. The worker exits after five minutes without references, calls, jobs, lingering objects or other activity. [[runner:9-30]]

A worker crash fails the session and triggers exponential backoff from one second to ten minutes for failures within the hour (recoverable immediately on manual retry or `Apply`), whereas an explicit stop suspends recovery until retry. A lost link allows five seconds for the worker to exit before the runner kills its process group and forks a fresh worker on next use; a second link loss within 60 seconds of recovery triggers the same backoff. [[runner:16-30]]

Inside the session worker, Durable separates interrupted execution from parked waits:

- Durable commits tool-call intent before running `execute()`. Restarting an already parked call leaves it asleep without running tool code; when execution is interrupted before a park or result commits, reopening reruns the call only when declared `replay: "safe"`. Replay-safe callers reuse nested calls by positional or explicit key (explicit keys are required after a wake), though tools that mutate external state still need an idempotency key. By default (`settings.restartLimit`, configurable including infinity), five interruptions without a new committed task state exhaust the limit, returning `restart_limit` on a replay-safe tool or marking a custom task `faulted` while model requests use their own retry policy. [[durable:265]] [[durable:341]] [[durable:391-396]] [[durable:432-436]]
- When a tool needs an external webhook, slow job or child task, it returns a `sleep` or `wait` request (paired with an optional `cancel` handler), removing the call's requirement for a live OS process. Approval gates in `beforeTool` hooks can pass, block or return an idempotent sleep request, and all gates rerun on wake. When woken, the tool runs again with its original arguments, the wake reason and its saved checkpoint. Ordinary callers awaiting a parked nested tool keep their process unless they park explicitly; Code Mode stops its QuickJS VM and thread when all outstanding nested calls are parked, while a script with `timeout_ms` keeps the worker alive until its deadline. [[target:10581-10582]] [[durable:398-436]] [[durable:479]] [[harness:423-436]] [[harness:567-570]]

Each machine backend decides how to run commands and access files, while the host checks the same machine permissions ([Part 1](#ia-places)) before using any backend. [[machines:10-32]] [[machines:93-96]] [[target:2591-2615]] [[target:2630-2708]] [[harness:638-657]] [[ssh:7-78]] [[radius:17-57]] [[ports:8-28]] [[ports:56-79]]

| Machine or channel | Transport and process topology | Credential and trust boundary |
|---|---|---|
| `This device` | Node handles file access by default, using the local `pi-env` daemon where available for search, programs and terminals (required on Windows; optional daemon-only mode) | Without a daemon on Unix, a shell watchdog cleans up tracked child process groups when the worker's pipe closes after a hard exit (`SIGKILL`, crash or out of memory) |
| `SSH host` (`pi.ssh.host`) | Server deploys the target OS's `pi-env` binary on first use (unavailable on Windows servers); workers connect via server-prepared `SshTargets` (`Work`) and reconnect on revision changes | Host keys require explicit trust; the server loads Pi-managed keys into its private `ssh-agent` and establishes a master connection for password hosts so neither enters worker memory. Workers share the server's OS user, so those sockets do not isolate sessions; every sign-in except the owner's own SSH setup restricts config to host, port and user |
| `Radius machine` & port forwards | Enrolled `pi-env agent` hosts synced into Global and reached via the server's Radius relay; `pi.radius` supplies `ForwardCarriers` for `This device` and Radius machines (SSH hosts refuse forwarding) | Workers never receive the Radius bearer; `This device` opens port forwards (up to 50, excluding Pi's port) only while signed in to Radius with remote access enabled |
| Machine & project `mcp.json` files | `MachineProcesses` starts stdio programs and `MachineFetches` routes HTTP MCP requests from the conversation's location machine (unlike Pi's server-level `mcp.json`) | Machine `mcp.json` defaults on and project `.pi/mcp.json` defaults off; HTTPS requests and token exchanges originate on that location machine, which handles both access and refresh tokens in transit while the server retains the stored refresh token (public URL logins are shared across locations; loopback URLs stay per-machine) |

The Files service checks symlink-resolved paths on every operation: `Use` reaches every folder available to the machine connection, whereas read-only access permits only the workspace's contributed `PlaceFolders` (main and unarchived subagent working folders) plus the session's uploads folder. If the folder source fails, read-only access contracts to the uploads folder until the source recovers, and outside paths receive identical refusals whether the target exists or not. [[files:24-30]] [[files:86-101]]

The Changes pane runs Git on the session's machine without a shell or optional locks, so repository inspection does not block an agent's Git commands. Every command runs under a 15-second limit with bounded output, literal pathspecs, and clean/smudge filters and external diff helpers disabled. [[git:25-41]]

Each machine's `pi-env` daemon keeps interactive terminals (`pi.terminals`) running across browser disconnects, plugin reloads and Pi server restarts (unavailable on Node-only `This device` without a daemon). Session agents may have up to eight of their own terminals running across the session -- each on a machine used by one of its conversations -- with call-keyed idempotent writes. [[terminals:3-18]] [[terminals:43-47]] [[terminals:84-89]]

Attached browser terminal views follow machine access live. When `Use` falls to `See`, the old connection stops accepting input, discards pending keystrokes and reattaches read-only; losing `See` closes the browser view while leaving the shell alive, whereas closing the terminal or archiving or removing its session kills the shell programs. [[terminals:76-92]]

<!-- fig id=fig-lifecycle title="Worker, Durable call and terminal state machines" tag="source-derived · state machines" source="runner sessions durable harness terminals machines" claims="C14 C17 C18 C23 C24 C36" -->
![Worker, Durable call and terminal state machines](figures/lifecycle.json)

**Stopping a worker does not close a terminal.** Durable resumes committed work when the worker restarts, and a parked call can resume after the worker exits; the machine daemon keeps the shell running until the terminal closes or the session is archived or removed, while losing read access ends only the browser attachment.

## Remote execution environments and the pi-env protocol

<!-- sec id=mx-env deck="The worker keeps its conversation state on the Pi host while a remote daemon runs commands, accesses files and sends HTTP requests from the target machine." claims="C69 C70 C71" -->

Pi Roam can run an agent's tools on another machine without moving the session worker, its SQLite journal or model-provider authorisation (though remote `mcp.json` requests still pass MCP tokens through the target machine, as [the machine boundary table](#mx-boundaries) notes). A client `Connection` on the Pi host sends requests over any duplex byte stream to the Rust `pi-env` daemon on the target -- over SSH, a Radius channel or a transport supplied by a plugin ([Section 4.2](#as-hydra) examines how `rcarmo.hydra` builds on that transport interface). The daemon emits a synchronisation line (`PI-ENV <token>\n`), and the client discards any earlier login-shell output; each subsequent frame (up to 16 MiB) tags a request ID and separates JSON metadata from raw binary payload, and the opening `hello` request reports the target's OS, path rules, executable path (`exe`) and optional feature flags before the client uses them. [[pienv:1-145]] [[pienvproto:1-48]] [[pienvproto:86-96]] [[hydraconn:13-26]] [[hydrawrk:68-85]]

Each request ID correlates streamed output and progress events until a result or error ends the request. The daemon registers each request before starting it, so an immediate cancel cannot overtake registration: cancelling an ordinary command kills its process group, whereas cancelling a kept-terminal attachment disconnects the viewer without ending the shell. Inside `serve` and `agent` sessions, the frame reader processes terminal input, resizes, foreground queries and `process` stdin in arrival order; results, errors, pings and watcher events take precedence over queued command output, while results with more than 64 KiB of payload queue behind that output so slow links delay bulk reads instead of control replies. [[pienvproto:23-70]]

Both sides send a `ping` every 5 seconds. Stdin EOF or 30 seconds without incoming bytes ends that execution session (allowing a long-lived `pi-env agent` to continue serving its other channels) and kills active command process groups -- though background processes left by an already settled command keep running, `process` requests terminate their group when the program exits, and Windows commands started suspended inside a job object can leave descendants running if job setup fails or a non-exempt packaged app spawns outside the job. After link loss, open requests fail without automatic retry because the target may already have completed them: ordinary handles stay bound to the lost daemon, file watchers reopen on the next daemon and report `overflow`, and the caller decides whether retrying is safe. [[pienvproto:72-84]] [[pienvproto:159-163]] [[pienvproto:300-319]] [[pienvsem:63-92]] [[pienvagent:178-188]]

`RemoteExecutionEnv` aims for the same observable results as `NodeExecutionEnv` across Linux, macOS, Android (Termux) and Windows (`x86_64` and `aarch64`), although diagnostic error text can differ. The client resolves relative paths, `~` and `file://` URLs under the target's path rules and maps error codes locally; when the daemon advertises `stagedWrite`, `writeFile` calls spanning more than one 512 KiB write stage their bytes in daemon memory before `commit` so an interruption beforehand leaves the destination untouched (earlier daemons write as Node does). Beyond Node's surface, the daemon implements `.gitignore`-aware directory listings (`listFiles`, which has no `NodeExecutionEnv` counterpart) and background fuzzy path search (`searchOpen` and `searchQuery`), which includes hidden entries while postponing directories selected for deferred traversal (`defer` patterns and macOS hidden flags) until a query names them; `LocalExecutionEnv` reuses both on `This device`. [[pienv:8-10]] [[pienv:34-55]] [[pienvproto:86-158]] [[pienvsem:1-43]]

| Binary mode | Invocation and transport | Isolation, flow control and lifecycle bounds |
|---|---|---|
| `pi-env serve` | Started on demand over `ssh` (`--token <hex>`, content-addressed SHA-256 binary in the remote Tools folder verified before every start) or locally | `request`/`result`/`error`/`event`/`cancel`/`ping` frames (≤ 16 MiB); ≤ 4,096 open handles (`EMFILE`); unwindowed command output slows the producer above 4 MiB unsent; `listFiles` defaults to 50,000 entries / 4 MiB / 10 s and `searchOpen` to 500,000 entries |
| `pi-env hold` (`keptPty`) | Detached process outside the daemon's group (and Windows job when permitted); private `0700` runtime folder (`<tmpdir>/pi-env-<user>`) with same-user Unix socket or SID-restricted Windows pipe | Avoids `XDG_RUNTIME_DIR` cleanup on SSH logout; retains last 4 MiB of output (slow viewers skip ahead without slowing the shell); exits 24 h after an unclosed program ends; ends early if an enclosing Windows job forbids breakaway or a `KillMode=control-group` unit restarts |
| `pi-env http` | Started on the first `connectionFetch` request via `process` (`exe` from `hello`), opening a nested framed connection over child stdio (`httpCredit` processed in arrival order); adds no authority beyond `curl` | HTTP and HTTPS (HTTP/1.1, ≤ 64 concurrent requests) using the target's OS trust store and proxies (loopback direct); configurable 30 s default response-head deadline (excluding slot wait; no body timeout); single-frame request body; 1 MiB per-response credit window; failed requests never resent; URLs and proxy secrets omitted from errors |
| `pi-env agent` | Long-lived outbound Radius relay client (user-service install on macOS/Linux, unvalidated `schtasks`/Termux support, or `--no-service`); channel opens with `{"type":"pi-env","token":"<hex>"}` | Ignores `XDG_*` on Linux and Android so shells and service managers find one enrolment; adds `forwards` (≤ 50 HTTP/WebSocket forward records matched by ID or port and tag) |

For `pi-env`-backed machine kinds, `pi.environments` separates shared server connections from per-worker environments without passing live sockets over Chord. On the server, `MachineKeeper` opens a machine connection on first use through the kind's `MachineHosts` connector and shares it among authorised callers: cancelling one caller's wait does not cancel the connection attempt, failed connects are not retained, and `ThingBlocks` (device policy, removal or an archived place) blocks connecting or drops an open connection. Because configuration, connector or policy changes can close a connection at any time, callers obtain the `MachineHost` again for each operation -- backing Files, browser terminals, folder placement and HTTP requests from the machine. [[machines:34-43]] [[target:2556-2591]]

Each session worker obtains its execution environment from the machine kind's `MachineEnvs` contribution while the held machine's reference stays live with `Work`; process starts (`MachineProcesses`), HTTP requests (`MachineFetches`) and upload-folder lookups (`MachineUploads`) use that environment and recheck `Work` on each call. SSH workers open their own connection using server-prepared `SshTargets` (sharing the server's `ssh-agent` and `ControlMaster` sockets as the same OS user, which do not isolate sessions), whereas Radius workers route through a server relay (`RadiusTargets`, `<ticket> <token>`) that checks `Work` on each channel, follows it and closes the session's channels if `Work` is withdrawn -- keeping stored SSH credentials and the Radius bearer off the worker. [[target:2603-2631]] [[target:2695-2708]] [[target:2726-2732]] [[radius:55-56]]

<!-- fig id=fig-pienv title="pi-env-backed execution path, detached holders and Machine registries" tag="source-derived · remote execution & machine registries" source="pienv pienvproto pienvhttp pienvagent pienvsem machines target radius" claims="C69 C70 C71" -->
![pi-env-backed execution path, detached holders and Machine registries](figures/pienv.json)

**The server and session workers reach the same machine through separate connections.** Each connection multiplexes remote operations without exposing stored SSH credentials or the Radius bearer to the worker, while a detached terminal holder can keep its shell running after the connection ends.

## Secrets, model authorisation and backup

<!-- sec id=mx-credentials deck="The server controls credential storage and resolution while workers receive request authorisation in memory and upload changes from their own stores." claims="C13 C32 C61 C62 C63 C64" -->

Pi Roam keeps one active vault per Pi while `Secrets` stores AES-256-GCM ciphertexts in its own server table, bound to each owning thing. On Linux and macOS, the default file vault (`pi.secrets.file`) keeps its key outside the backed-up data directory, whereas the macOS Keychain vault loads its key through `security` on each read without caching. Migrating to another vault or rotating the active key re-encrypts every saved secret and never deletes earlier keys. A backup still needs the key that encrypted its values: the recovery key for a file vault, original Keychain item access on macOS, or both keys when taken during a migration. [[secrets:10-62]] [[target:6122-6129]] [[target:6304-6308]]

Owners can also configure provider keys and headers in Settings or `models.json` using login-shell variables (`"$NAME"`) or command expressions (`"!command"`); a provider using either dynamic form accepts configuration edits only from owners. On Linux, entries in `/etc/pi/models.json` and `models.d/` take precedence over entries of the same name in the Pi's server config folder, and device policy rejects literal API keys. On Unix, `pi.shell-env` reads the server user's login shell with a minimal terminal environment when a variable is first followed and re-reads only when a startup file it read changes (Windows reads user and system registry environments). A failed read marks values untrusted, and two watch failures stop following until reload or restart; for `"!command"` entries, the server keeps the command expression, runs it once per request in the server user's home directory, and uses its output without saving the resolved credential. [[providers:88-95]] [[providers:114-146]] [[shellenv:7-41]] [[target:3070-3083]]

The session worker sends model requests directly to the provider while the server resolves the credential for each request (serialising at most one credential refresh per provider at a time) and returns authorisation in memory. The worker fetches the definitions of the models in use together and refreshes them when configuration changes; for configurable providers, it binds each request to the model definition's revision. A changed definition refuses as `stale` so the worker fetches the new definition and retries once within its request budget, whereas a changed key with an unchanged definition resolves against the current configuration. The authorisation address overrides the definition's address and headers merge once, while changing a provider's route clears its saved key on the server. [[providers:90-98]] [[harness:625-639]] [[target:2917-2937]] [[target:2986-2994]] [[target:3084-3093]]

When prompt-cache warming is enabled and the estimated saving exceeds the refresh cost, the worker repeats a conversation's last bound request with a one-token cap before its cache entry expires. Warming ends at most an hour after the original request, tightening to 30 minutes after that request once a top-level run settles while subagents stop when their run ends. A new request or compaction cancels warming, and a changed context or definition, failed refresh, worker stop, reload or loss of `Use` ends the cycle without retry; Durable records reported refresh usage against the conversation. [[providers:99-103]] [[target:3094-3118]] [[harness:636-638]]

Image and classifier models stay out of chat pickers and are exposed to the `classify` and `generate_images` tools through `TypedModels` on the worker under the same provider `Use` rule. Generated images are saved into the conversation machine's session uploads folder; image generation requires a machine and is never replayed after a restart because the operation is paid. [[providers:104-107]] [[modeltools:10-88]] [[harness:645-646]]

| Credential or model mechanism | Server storage and execution | Worker or browser boundary |
|---|---|---|
| File & Keychain vaults (`pi.secrets`) | File vault: `0700` sibling folder, `0600`/`0400` 32-byte key file, Crockford-base32 recovery key; Keychain: uncached `security` lookup | Workers cannot open `Secrets`; owners can reveal the file-vault recovery key in Backup Settings without the page keeping it |
| Dynamic keys (`pi.shell-env`) | Login shell capped at 5 s and 16 MiB per stream via fresh `0700` temp directory; `"!command"` capped at 10 s within a 15 s request wait | Server keeps the variable or command expression; resolved values enter only per-request authorisation in memory |
| Request authorisation (`ModelProvider`) | Configurable providers check `authorize({ model, revision })` (`Use` tick); external providers such as Radius use plain `authorize({})` | Worker keeps catalogue headers separate, merges auth once and sends HTTP(S) requests directly to the provider |
| Typed models (`pi.model-tools`) | Uses the provider's credential; never accepts tool-supplied URLs or headers | Writes generated images to `<uploads>/<session>` on the conversation machine; interrupted image runs return `interrupted` |

The backup plugin stays loaded (unless denied by device policy) so it can remove obsolete pending changes from store outboxes even while uploads are off; in 1.12.0, Settings can turn an existing backup off while configuration (`pi.json`) enables backups once a valid machine-folder or Radius target is available. The server (`server-<device-id>`) and each running session worker upload changes from their own stores independently, and the server starts up to two idle workers at a time to bring behind-target session backups up to date. The first upload or a changed target copies the whole store, whereas later uploads send increments unless a paused or stopped store discards pending history after 30 days without uploads (stores that are merely retrying keep their increments). Updating a plugin creates no automatic restore point: if an update migrates stored data, subsequent backups record the migrated state. [[backup:7-30]] [[backup:48-68]] [[backup:82-96]]

| Backup state or restore phase | Condition and retry rule | Operational effect |
|---|---|---|
| `synced` / `retrying` / `paused` | `retrying` retries by itself; a failing catch-up backs off from 30 min, doubling, up to 1 day; `paused` holds commits for 30 days while off | Session execution continues unaffected; resuming within 30 days uploads pending increments |
| `stopped` upload states | `diverged`, `behind` (lost uploaded commits), `refused`, `invalid_target`, or `catch_up_failed` (7 days) | Stops backup uploads for that session without stopping the session itself; requires owner action or session reopen |
| Restore eligibility & cut-over | Supervised `pi-roam start` on a new Pi with no sessions (archived included) and active `File vault`; refuses edits during restore | Checks any supplied recovery key before staging; cancellable until the server starts writing the restore mark |
| Sealed first-start setup | `restore-carry-overs` exports initial records before pull, refreshes and seals them afterwards, and applies in order: browser sign-ins, vault, logins, machines | Updates matching Global providers and SSH hosts without replacing working or file-managed accounts; without the old file-vault key, logins under it are discarded (self-managed vaults keep readable values) |

Restoring replaces a new supervised Pi that holds no active or archived sessions, taking the server data left by a chosen device together with every session whose latest upload came from that device, then assigning a fresh device ID. Before pulling the backup, the new Pi exports its initial records. After the pull, it refreshes eligible records and seals them with its own key, and the restored Pi reapplies them after restart in prescribed order so the owner's browser sign-in, vault, Global provider logins and configured SSH hosts survive. Without the original file-vault recovery key, the restored Pi discards logins encrypted under that key, whereas a vault managing its own key keeps values whose key stays readable. [[backup:19-25]] [[backup:70-86]] [[secrets:48-60]] [[providers:108-110]] [[ssh:73-74]] [[target:6313-6369]]

<!-- fig id=fig-dispatch title="Revision-bound model authorisation and split-store backup" tag="source-derived · model auth & backup" source="secrets shellenv providers target harness backup" claims="C13 C32 C61 C62 C63" -->
![Revision-bound model authorisation and split-store backup](figures/dispatch.json)

**Model requests and backups cross different boundaries.** A worker obtains in-memory authorisation for each request and sends it directly to the provider, while the server and workers upload their own store changes independently and restore requires the original vault keys to recover saved credentials.

# Agent harness, Code Mode and UI host

<!-- part id=part-inside tier="STUDIO" art=host deck="How a session worker builds prompts and sandboxes from held things, coordinates subagents, and mirrors state in the browser." -->

## Session capabilities and Code Mode

<!-- sec id=ag-session deck="The harness selects tools and prompt updates from the session's grants while Code Mode runs scripts in QuickJS and uses Durable's journal to recover interrupted work." claims="C11 C13 C24 C28 C37 C38 C47" -->

The session's agents act under one party (`agent:S`), holding Editor in their own session plus any roles granted elsewhere. The harness opens the session's workspace and agent record under that party: the agents see their session and the things coming down from ancestors, while workspaces without a role do not exist for them except as `inert` ancestor path entries in workspace listings without a kind filter. [[overview:39-41]] [[target:82-90]] [[harness:45-59]] [[harness:133-134]] [[harnessreadme:37-44]]

Plugins contribute agent capabilities through per-call target tools, reactive runtime parts, or both together (as coding tools do for execution and switch management): [[harness:47-56]]

- Acting kinds (such as Markdown documents or Canvas boards) install `thingTools` even when the session holds no instance of the kind, allowing creation tools to run before an object exists; each call opens its target and checks the required permission. [[harness:135-152]]
- Shaping kinds (such as tool switches or model providers) register `thingHarness` parts that run again when their held list or grants change, while explicitly watching any internal state (such as switch edits) they depend on. Built-in switchable tool sets implement `AgentTools` using the nearest override held with `Use`, pairing per-tool switches with a `manage` switch that controls whether agents receive the kind's own management tools. Agents still need Admin to mutate switches, and creation stays available when no instance is held. [[harness:220-237]] [[harness:448-456]] [[harness:502-513]] [[codingtools:30-44]]

The harness depends on live references to the session workspace and its agent record. While either reference is loading, the harness keeps its existing tools for up to five seconds without building replacements or starting new effects; a denial, failure or longer interruption withdraws the tools and runtime parts until a live pair is available again. [[harness:239-255]]

Durable renders keyed prompt sections before each model request. After compaction or reset it records a complete baseline, and thereafter appends a positional `pi.system` entry only when a section's text or a tool's declaration changed (reordering unchanged entries sends nothing). A tool change can still break the cached prefix, and on models without positional system updates any section change rewrites the leading prompt. While a conversation's machine loads on a cold worker, the `machine` section keeps its previously shown line when one exists and otherwise reports that no machine is available. [[harness:381-418]] [[harness:593-596]] [[promptreadme:28-36]] [[durable:489-489]]

Each user input starts with a `<sender>` block, followed on a person's message by an optional `<chat>` digest before the message text, and then numbered `<mention>` blocks after the text. A message can contain up to 100 mentions, of which the worker expands the first 20 as a send-time snapshot under `agent:S` authority: unavailable mentions keep their identifiers without content, and attributes distinguish truncated content, denied access, failed reads and mentions beyond the limit. [[harness:383-391]] [[mentions:20-72]]

| Harness surface | Representative components or keys | Prompt and execution behaviour |
|---|---|---|
| Enabled direct tools | `read`, `write`, `edit`, `bash`, `codemode`, `handoff` | Full JSON schemas sent on every request while enabled; `handoff` sets `callers: ["model"]` so scripts cannot invoke it |
| `AgentTools` switches | `coding`, `codemode`, `places`, `context`, `docs`, `model-tools`, `subagents`, `terminals`, `vcs`, `control`, `ports` | Nearest override held with `Use` wins; turning `codemode` off removes it from all conversations on the next request while a running script finishes under per-call checks |
| Keyed prompt sections | `codemode`, `senders`, `identity`, `where`, `mentions`, `history`, `machine`, `workspace_instructions`, `AGENTS.md` file paths, `skills` | `identity` appends local source paths while `agent:S` holds `Work` on `This device`; prompts list skill names, summaries and paths while mentioned skills arrive inline |
| Code Mode state | `api()` discovery plus `store(key, value)` and `load(key)` | `api()` observes the tool catalogue at script start; `store`/`load` keep JSON per conversation (forks see values as they stood at the fork entry) |

<!-- fig id=fig-agent title="Session harness pipeline and Code Mode execution" tag="source-derived · harness pipeline" source="overview target harness promptreadme durable catrules" claims="C11 C13 C24 C28 C37 C38 C47" -->
![Session harness pipeline and Code Mode execution](figures/agent.json)

**Code Mode makes tool discovery part of script execution.** The model receives a short directory of deferred tools, and a script requests the signatures it needs via `api()` before calling those tools under the session's existing permissions.

Code Mode keeps deferred tool schemas out of the initial model request when many plugins and MCP servers are active. Each script runs in a dedicated worker thread with a 64 MiB QuickJS WebAssembly VM and no separate CPU limit beyond `timeout_ms` (`Stop` ends the thread); exceeding 64 MiB fails only that script, and sessions that never invoke `codemode` load no Wasm. [[harness:545-566]] [[durable:464-473]]

While `api()` reads the tool catalogue as it stood when the script started, calling a tool in a `pending: true` namespace (such as a connecting MCP server) waits up to a minute for the tool to register, failing sooner once the namespace stops advertising pending tools. Nested calls return structured values, bounded text or image blocks (`tools.bash()` retains at least 1 MiB of command output so scripts can filter it before returning). Tools that declare `subject()` attach a compact JSON receipt to nested calls that reached intent, letting transcript UI cards identify created artefacts without relying on the truncated arguments shown in the script's call list. [[harness:545-588]] [[harnessreadme:16-20]] [[durable:343-343]] [[durable:389-395]] [[durable:473-476]] [[codingtools:14-48]]

| Resource or output surface | Default bound | Configuration and overflow behaviour |
|---|---|---|
| Direct `read` and `bash` output | 2,000 lines / 50 KB | `maxLines` (100 to 100,000) and `maxBytes` (4 KB to 10 MB) on `pi.tools.coding` |
| Script `tools.bash()` output | At least 1 MiB retained | Rises with `maxBytes` above 1 MiB so scripts can filter large command output in memory |
| Script return budget | 10,000 tokens | `maxOutputTokens` on `pi.harness.codemode` or `max_output_tokens` in `// @options` (about 40,000 characters); excess text goes to a temporary file |
| QuickJS VM heap | 64 MiB | `CODEMODE_HEAP_BYTES` per script isolate; exceeding the cap fails only that script |
| Nested-call `subject` receipt | 1,024 JSON characters | Oversized, non-JSON or throwing `subject()` returns are dropped with `subject_dropped` without failing the script |

After a restart or wake from parked calls, Code Mode reruns the script with the same virtual clock, UTC time zone and seeded random sequence. It supplies recorded discovery answers and nested-call results in order and reattaches completed or running nested calls by key: completed calls do not run again, whereas an interrupted nested call follows its own replay policy (so replay-safe operations with external effects still require idempotency). If the script takes a different execution path, the sandbox fingerprint or Code Mode version changed, or `timeout_ms` expired, the rerun fails instead of continuing with inconsistent state. [[durable:391-394]] [[durable:477-488]]

## Subagents, peer messaging and continuity

<!-- sec id=ag-hands deck="Subagents share a session worker while the server checks peer messages against workspace and inbox rules and searches indexed transcripts without starting idle workers." claims="C15 C39 C40 C41 C65" -->

The server stores each subagent's settings on the session's agent record, while a child Durable conversation runs inside the same session worker. Spawning and managing subagents require Code Mode; withdrawing the subagent tools prevents new calls without cancelling running subagents or deliveries. A fresh subagent receives its task alone, whereas a fork also inherits the parent conversation up to the start of the current turn (with optional model or location overrides). Asynchronous spawns return immediately so the child's report arrives later as a subagent message; waiting spawns park until the child submission settles and return the answer directly, `once` also archives the child, and either waiting mode can attach an object schema for a validated `reply` tool. [[sessions:134-148]] [[subagents:7-55]] [[subagents:98-113]] [[target:4133-4153]] [[durable:261]] [[durable:435]] [[harness:676-693]]

The harness filters the tools available to each subagent, stripping management tools explicitly marked main-only (`scope: "main"`, such as subagent `spawn`/`update`/`stop` and peer messaging) from every child conversation: [[subagents:27-38]] [[subagents:98-106]] [[target:4133-4145]] [[harness:678-693]]

| Requested tools argument | Effective tools granted | Isolation and reply behaviour |
|---|---|---|
| Omitted (`null` or unset) | Every tool the main agent holds except `scope: "main"` tools | Inherits the session's active direct tools and Code Mode namespaces |
| Effective allowlist (`["read"]`, namespaces, or `["codemode"]`) | Named direct tools and whole namespaces, plus `codemode` and sibling `send`, `answer`, `list` | Naming an individual namespace member selects nothing; `["codemode"]` grants those sibling tools alone |
| Empty (`[]`) or unmatched names | No ordinary tools and no `codemode` | Isolates untrusted-text readers so output flows only through the final answer (or schema `reply` when requested) |

The composer distinguishes messages that steer the current run from follow-ups that start another. A steer normally enters after the current tool round (if the run has already answered and is finishing after-run tasks, the steer starts the next run). A follow-up waits in `pi.inbox` until the run answers and can be withdrawn by its sender before placement; retrying a submission with the same `requestId` does not submit it twice. [[durable:96-99]] [[durable:129-145]] [[durable:645-660]] [[sessions:60-72]] [[transcript:42-49]]

Chat mode is available in the main conversation whenever another person holds `Send` permission (even while offline), stored per person, session and device and initialised from presence when the composer first opens. Messages addressed to people write display-only `ChatEntry` rows without starting a run, whereas mentioning `@Pi` redirects the message to the agent instead. The next person-to-agent input includes up to 100 unread chat messages from `ChatDoc` (counting any omitted lines); because the digest is marked heard after submission, simultaneous sends can both include it. [[sessions:703-738]] [[transcript:42-49]]

Because `send` and `stop` on `pi.sessions.agent` admit people only, cross-session agent collaboration runs through `pi.agent-to-agent` on the server (main agent only; subagents never receive it). Each effective `pi.agent-to-agent.messages` thing defines a peer network: Global seeds one installation-wide network, `Override here` creates a separate network with boundaries in both directions, and `Disable here` turns peer messaging off for that subtree. Creating, overriding, disabling, moving or switching a network requires Admin for people and agents alike, and `Share` warns when enabled peer tools let session collaborators reach other sessions through that agent. [[a2a:3-43]] [[sessions:54-75]] [[target:4499-4518]]

Each session also has a server-side inbox (`SessionInbox`, `open` ordinarily and `replies` while Private unless explicitly set for the current privacy state; set by people at Editor or agents at Admin). To initiate a message, read the target's latest answers or stop its current run, both sessions must have an effective Agent to agent thing, and the server starts the target's worker if it is down. Either both sessions share the same network with the target's inbox `open`, or the caller's `agent:S` party holds Admin at the target. Each newly initiated `send` grants one return message while both sessions stay live -- needing only live sessions and an unspent grant, spent before placement under a deterministic request ID without restoration on unknown outcomes. A return grant permits neither answer reads nor stop, while `stop` halts the target's active run and withdraws queued peer messages. [[a2a:15-85]] [[target:4499-4518]]

| Coordination or recall path | Scope and authority check | Storage and execution rule |
|---|---|---|
| Busy input (`steer` vs `follow-up`) | Human `Send` tick (`Participant`); `Enter` steers, `Alt+Enter` queues | Steers join after the tool round (or start next run during after-run tasks); follow-ups wait in `pi.inbox` |
| Multi-person Chat mode (`ChatEntry`) | Main conversation when another person holds `Send` (`Mod+Shift+Enter`) | Display-only write (`@Pi` redirects to agent); next person-to-agent input includes up to 100 unread lines |
| Peer network (`pi.agent-to-agent`) | Main agent only; effective network at both ends, plus shared+`open` or target `Admin` | Server broker can start target worker; initial `send` grants one return `send` (spent before placement) |
| Transcript search (`pi.search`) | `SessionSearch` checks `Read` before ranking and on results; `SearchHistory` is self-only | Derived `server/search.sqlite` index (outside Radius backups) updated only while workers are open |
| Context recall (`pi.context`) | Calling conversation only (`search`, `read` in Code Mode; `handoff` direct) | `search` flags `incomplete` on index lag; `read` quotes up to 50,000 characters without tool args/results |

Long-running conversations separate active model context from stored transcript history. Active requests read from the newest `pi.reset` marker onward. Compaction (started automatically in the background before blocking limits or requested manually) appends a `pi.compaction` summary entry and retained-context boundary while keeping earlier entries in storage. Explicit `handoff` (invoked only when a person asks) appends `pi.reset` at the end of the tool round and continues the same run and conversation with a note of up to 100,000 characters. [[durable:96]] [[durable:717-749]] [[harness:538-547]] [[context:44-49]]

Open session workers index committed user and assistant text (including CJK character sequences) into `server/search.sqlite` from bookmarked offsets, trimming any indexed tail beyond Durable's recovered end on reopen -- though reused entry IDs after a lost tail or rows from a lost whole conversation can persist until rebuild. A missing or incompatible index requires a server restart, and permanent session removal purges its rows; main conversations index whenever open, subagent conversations index once named or archived, and forked conversations index inherited messages once in their originating conversation. [[sessions:272-299]] [[search:7-52]]

People search across readable sessions through `SessionSearch` without starting idle workers, checking `Read` before ranking and again on returned sessions. Agents search their own calling conversation through `pi__context__tools__search`, stopping before the first entry still in the current context (or searching the whole conversation when neither compaction nor handoff has occurred) and returning `incomplete` when indexing lags. To inspect originals, `pi__context__tools__read` returns bounded quotations (up to 50,000 characters inside `<history>`, omitting tool arguments, tool results, raw reasoning and mention expansions, while forks can still read inherited prefixes) directly from the worker's Durable store. [[sessions:247-251]] [[harness:593-611]] [[search:12-40]] [[context:20-45]]

<!-- fig id=fig-peers title="Fenced peer agent networks and split transcript search" tag="source-derived · peer fences & search" source="a2a target sessions harness search context durable" claims="C40 C41" -->
![Fenced peer agent networks and split transcript search](figures/peers.json)

**Peer messaging can start another session's worker; transcript search does not.** The server checks initial peer messages against network and inbox rules, granting one reply while both sessions stay live; search reads a derived server index while the calling conversation's original entries stay in its worker store.

## Collaborative documents, code review and sandboxed widgets

<!-- sec id=ag-collab deck="People and agents edit shared documents and boards while review comments track line anchors and widgets run outside Pi Roam's browser origin." claims="C66 C67 C68" -->

People and agents can edit the same text without replacing one another's entire copy (`<plugin>Plugin.text` and `textServer`, bound to CodeMirror via `useCollabText`). Each character has a stable identifier, so an insert or delete names the characters it affects instead of their current positions. The browser displays pending edits over the last committed text and removes each pending batch once its committed row arrives; the owner records browser client membership and the last accepted batch so a retry never applies twice, whereas server-side agent edits receive a client number without persistent membership. A `resync` response tells a browser client that its attempt changed nothing, while a client whose membership expired drops earlier attempts whose outcome is unknown instead of repeating them. Individual edits whose positions can no longer be identified are dropped (leaving an accepted batch empty if all its edits dropped, whereas batches citing foreign ID ranges are refused), and live selections travel over `textCursors` events. [[target:851-926]] [[plugins:368-373]]

Markdown documents (`pi.markdown-documents.document`, rendered with raw HTML disabled) expose shared text to agents through exact `edit` replacements and whole-document `write` calls. Exact replacements apply all edits or none while preserving concurrent typing, whereas a whole-document write changes the differing stretch and can overwrite text typed there since the agent last read it. A reader's comment stores a `TextAnchor` naming the first and last character IDs and their lineage so the selected range moves with edits. Sending comments requires Send on the document's home session (refused for documents living outside a session, and deduplicated on retry), where the server resolves each anchor against the current text and marks fully deleted selections `deleted="true"`. [[target:948-960]] [[target:6712-6735]] [[mddocs:7-82]]

Canvas boards (`pi.canvas.board`) store vector items alongside separate keyed shared texts for each text item, keeping viewer presence, view-following, cursors and strokes-in-progress outside persisted board state. Sending a board to the home session's main agent (`<canvas-send>`, requiring Send held through delivery) passes the viewer's visible region and optional note. The agent then calls `view` on that region to obtain a gridded PNG (reporting `left` when a busy board exceeds the rasterisation budget) alongside paged item JSON. [[target:915-924]] [[canvas:7-114]]

Code reviews (`pi.vcs`, backed by Git through `VcsBackends`) check machine access on reads that touch the repository. Session presence is required, agents need Work, callers with Use read any repository on the machine, and read-only access requires `pi.files` to confirm that both the working folder and repository root lie inside the session's `PlaceFolders` after resolving symlinks. Review comments anchor to a file path, side (`old` from the pane only, or `new` against the current file on disk), line span and quoted text. Unsaved drafts cannot attach to changed lines; saved threads follow their quoted lines when possible, and appear as `Outdated` or outside the selected range when those lines change or leave the range. A person's new comments stay private drafts until sent together (`<review-comments>`), whereas agent comments appear immediately; only a comment's author edits or removes it, while anyone present can resolve or reopen its thread. [[vcs:7-105]] [[files:24-30]] [[files:86-101]]

| Collaborative surface | Shared server state and bounds | Ephemeral or private state | Agent and security boundary |
|---|---|---|---|
| Markdown documents (`pi.markdown-documents`) | Single text ≤ 2 MiB UTF-8 on server writes (2 Mi UTF-16 units in browser); raw HTML disabled | Live `textCursors`; unsent `TextAnchor` drafts kept per device | Server resolves `<quote>` (≤ 2,000 UTF-16 units) at send; 1 to 50 comments (≤ 4,000 characters) need home-session `Send` |
| Canvas boards (`pi.canvas`) | ≤ 5,000 items, 200,000 pencil points, 500,000 text characters; 1,000 newest erased items kept for undo (none after `Clear`) | Presence, view-following, cursors and strokes (≤ 60 events/s per caller; end/cancel always pass); 100-step personal undo | Agents call `view` (PNG with `left` count + ≤ 50 KiB JSON pages) or `read` (JSON pages); `<canvas-send>` needs home-session `Send`; `Clear` (`wipe`) is for people with `Admin` |
| Version-control review (`pi.vcs`) | ≤ 200 revisions, ≤ 3,000 files (new folder = 1 entry), ≤ 1 MiB line-cut patch; comments ≤ 8,000 characters quoting ≤ 50 lines | Unsent human drafts; requests patch after 150 ms near viewport (≤ 4 in flight; cuts link 4 MiB behind) | Agents need `Work`; `Read` needs `pi.files` with folder and repository root in `PlaceFolders` |
| HTML widgets (`pi.html-widgets`) | Every HTML version kept (≤ 2 MiB); one `pi.state` JSON object (≤ 1 MiB) across versions | Per-frame `pi.presence` (≤ 4 KB JSON, ≤ 10/s, unsaved); local view variables | `Read` grants viewing, `pi.state` edits and `pi.send` (≤ 64 KB, needs session `Send`); `source` (agents) reads HTML; `Write` publishes versions and runs per-frame code |

A widget (`pi.html-widgets.widget`) executes only inside a sandboxed frame served from `/x/pi.html-widgets/frame` under an opaque origin: its scripts cannot access Pi Roam's sign-in, browser storage or host page, although they can load HTTPS resources (agents also need the separate `source` tick to read HTML text). The server keeps every HTML version and shares one JSON `pi.state` object across versions, readable and editable by anyone holding `Read`. [[widgets:7-36]] [[widgets:88-105]] [[target:6621-6640]]

A frame displays a proposed `pi.state` change immediately while the server validates all Delta operations in one commit, rejecting the whole change (and reverting the frame's display) if any path is invalid or the resulting JSON exceeds 1 MiB. Widget authors create shared collection objects once and update individual keys; when two frames change the same key concurrently, the last write wins. [[widgets:37-40]] [[widgets:64-70]] [[widgets:100-101]]

Widget communication and remote frame execution use distinct permissions. Calling `pi.send(value)` from widget script posts a message attributed by the host to the viewing person (requiring that person's session Send permission, deduplicated on retry and kept queued across Stop). Separately, `Write` lets a caller publish versions, list open viewer frames and run async JavaScript in one selected frame (`run`, waiting 10 s by default and at most 60 s for up to 1 MiB of returned JSON). The newest version's first 20 deduplicated console, uncaught or resource errors are stored and appended to the next model request's `html-widgets` prompt section as untrusted text until a new version clears them. [[widgets:42-52]] [[widgets:74-77]] [[widgets:98-110]] [[target:6672-6697]]

<!-- fig id=fig-collab title="Collaborative editing, anchored review comments and opaque-origin widgets" tag="source-derived · collaboration & widget sandbox" source="target plugins files mddocs canvas vcs widgets" claims="C66 C67 C68" -->
![Collaborative editing, anchored review comments and opaque-origin widgets](figures/collab.json)

**Editing a shared object and sending an agent a message are separate operations.** Document comments resolve character anchors against current server text on send, Canvas sends identify a region for the agent to inspect, and widget scripts run outside Pi Roam's browser origin over explicit interfaces for shared state and session messages.

## Page host and UI extension points

<!-- sec id=ag-ui deck="Stateless React projections render held reference snapshots through replaceable tokens, slot registries and viewport-windowed engines." claims="C5 C42 C43 C44" -->

Pi Roam's browser runtime (`src/web/page.tsx`) mirrors the server's capability model without duplicating domain state. `HeldStore` maintains client-side reference holds (`read`, `can`, `plain`), re-subscribing automatically across reconnects, while uncaught render or promise errors are attributed to the originating plugin bundle and reported back to the server (`web/page-errors.ts`); if the chrome facet itself fails to mount, `no-root.tsx` renders CLI recovery instructions (`pi-roam status`, `pi-roam apply`) in place of a blank screen. [[page:8-16]]

Full-page applications (`appView`, such as `pi.coding.app`) are pure browser constructs resolved by `pickApp` from the URL `?app=` query, the nearest ancestor workspace's `opensWith` setting, or the installation's `DefaultApp`. An app either shares the top window row (`extendIntoTitleBar: true` via `useTitleRow`, as Coding does for session tabs on desktop) or manages outer chrome visibility directly (`chrome: "app"` via `useChrome(visible)`). For individual kinds, `thingPage` keys component mounts by target ID so local React state never leaks between things, handling loading, `"Not available"` and error states before rendering `ThingViewProps`. [[page:67-76]] [[apps:5-62]]

`docs/ui-extension-points.md` standardises how plugins extend pages without importing private host internals:

1. Token replacement (`Components` with `componentOf(Token, Impl, { replaces: true })`) swaps any named surface -- `TitleBarView`, `RailFootView`, `CodingScreenTitle`, `SessionStripView`, `PaneTab`, `ComposerFooterView` or `AnswerFoot` -- passing either a headless model or pre-rendered pieces plus `BuiltIn` so wrappers can filter or rearrange items non-destructively. [[uiext:11-33]] [[uiext:169-245]]
2. Place and kind registries (`CodingRailSections`, `CodingRailRows`, `SessionParts` / `sidePart`, `ComposerParts`, `FileViewers`, `ToolCards`, `EntryRenderers`, `HomeParts`, `PiSettings`, `MachineSettingsParts`, `ShareParts`, `MentionTypes`) compose entries contributed across active plugins in deterministic plugin order. [[uiext:35-42]] [[uiext:80-167]]
3. In-place declarations (`TitleBarTitle`, `TitleBarItem`, `usePhoneNavigation`) project contextual controls into window chrome for the exact lifetime of the mounted subtree, while a single scoped key dispatcher coordinates `⌘K` and shortcut bindings across popovers and split panes. [[page:15]] [[uiext:44-62]]

To keep large transcripts and source views responsive without allowing arbitrary dynamic `import(x)` inside plugin bundles, `page.tsx` provides shared lazy engines (`KaTeX`, `Pele` and `Shiki`) through `MarkdownEnginesProvider` and `CodeText`. Tokenising an entire 1 MB TypeScript file in Chromium produces 233,000 spans and 480 MB of DOM; `CodeText` colours visible 64-line blocks on demand, keeping the live tree near 2,000 nodes (33 MB) while warming common grammars during idle frames (`useWarmCodeColors()`). [[page:32-62]]

<!-- fig id=fig-ui title="Browser host and UI extension architecture" tag="source-derived · UI architecture" source="page apps uiext" claims="C5 C42 C43 C44" -->
![Browser host and UI extension architecture](figures/ui.json)

**Browser surfaces project live `HeldStore` snapshots through token replacement, slot registries and mounted chrome controls.** Plugins replace named tokens in `Components`, register entries into place and kind slots (`sidePart`, `fileViewer`, `toolCard`), or mount declarative title-bar items without coupling bundle instances.

# Extending Pi Roam in rcarmo/pi-roam-plugins

<!-- part id=part-assessment tier="OBS" art=catalogue deck="How a 34-plugin catalogue composes internal backends, storage layers and collaborative UX on public host contracts -- and where the architecture trades off." -->

## Extending internals in rcarmo/pi-roam-plugins

<!-- sec id=as-internals deck="Plugins extend machine and model interfaces, keep high-rate records in separate stores and contribute conversation updates without changing the host." claims="C25 C45 C46 C47 C72 C73 C74 C76 I1" -->

A plugin can add a machine kind without changing the tools that run commands on it, or restrict model selection without replacing the session harness: both designs implement an existing host interface and keep privileged operations behind a server-side service. Other extensions separate storage or prompt lifetimes -- recording high-frequency counters outside `ThingsStore` or keeping a shared checklist in the session worker and adding a snapshot to the conversation only when the model needs a new copy. In `rcarmo/pi-roam-plugins`, package workspaces and `chord.plugins` ship dormant-by-default (`"default": "off"`) TypeScript plugins ([Section 2.1](#mx-kernel)), with on-demand `docs/agent-guide.md` topics readable even while a plugin is off. Cross-plugin contracts are published either through `./contract*` package exports (`rcarmo.plan` `./contract.server`) or through shared repository modules (`plan-contract` and `steward-contract`). [[catreadme:3-6]] [[catreadme:42-77]] [[catrules:5-32]] [[shared:104-109]] [[planreadme:87-89]]

<!-- fig id=fig-catalogue title="Mapping rcarmo/pi-roam-plugins onto host contracts" tag="source-derived · catalogue architecture" source="catreadme catrules panes shared" claims="C45 C46 C48 C49" -->
![Mapping rcarmo/pi-roam-plugins onto host contracts](figures/catalogue.json)

**Catalogue plugins select the host contracts they need.** Some contribute an execution backend; others supply a view, an agent tool or a shared service, with cross-plugin Chord contracts listed below the bars.

### Remote machine transport (`rcarmo.hydra`)

A machine plugin contributes a server connector and a worker execution environment; `rcarmo.hydra` implements both over `pi-env`'s custom transport ([Section 2.4](#mx-env)). See [Section 4.2](#as-hydra) for its outbound Iroh topology, guest account separation and channel-brokering workflows. [[hydracontract:29-54]] [[hydrasrv:284-290]] [[hydrawrk:183-230]]

### Delegated model provider (`rcarmo.steward`, experimental)

Experimental `rcarmo.steward` delegates an upstream provider through separate direct-allowlist and `Auto`-routed model selections (independent after the first routing edit, allowing `Auto` to pick models hidden from direct selection). Steward restricts selection only through its own provider -- operators separately apply `Disable here` to hide the upstream provider in that folder, while other visible providers stay accessible. Choosing the upstream requires `Configure` on Steward, `Manage` on the provider and `Share` in its home, and Steward rechecks that recorded approval before each dispatch; the calling worker omits `apiKey`, `headers`, `env` and `signal` from the options crossing `StewardProxy` (propagating local cancellation through the relay) while keeping the bounded transcript and its folded system and tool messages intact. [[stewardreadme:5-33]] [[stewardreadme:55-57]] [[stewardwrk:62-93]]

To run the upstream adapter without exposing configured credentials, endpoint URLs, classifier IDs or raw diagnostics to the calling worker, Steward creates a private workspace without an agent role, records ownership for restart reaping, grants the role, verifies that no provider is usable before the local worker starts once over a Unix socket, authenticates that worker locally and only then exposes the approved provider. Requiring a local runner, the broker persists no conversation transcript, ends active requests on server restart and runs no background cache warming; provider adapters stay trusted code (Steward cannot inspect credentials they obtain internally, such as Amazon Bedrock's ambient AWS chain, or scrub model names from replies and the Usage ledger), while masking contracts admit server code only. [[stewardreadme:17-23]] [[stewardreadme:35-37]] [[stewardreadme:45-60]]

### Dedicated SQLite ledgers and viewer-bound sampling (`rcarmo.usage` and `rcarmo.telemetry`)

High-frequency accounting and host telemetry use storage lifetimes matched to their rate. `rcarmo.usage` retains 30 days of daily token and cost totals in `usage/ledger.sqlite`, comparing consecutive requests to the same provider and model in a conversation to flag possible cache re-billing (only the provider can confirm the actual charge). `rcarmo.telemetry` keeps deduplication records and queued export batches in a separate WAL database (`telemetry/usage.sqlite`, evicting oldest batches above 10 MiB): it exports aggregated model counters over Carbon TCP and queries the metrics server over HTTP (up to 16 MiB, refusing redirects), with neither transport providing authentication or encryption, and excludes prompt text, individual re-bill events and hardware readings. [[usagereadme:17-25]] [[usagereadme:47]] [[telemetryreadme:13-17]] [[telemetryreadme:39-47]]

Hardware sampling runs transiently in memory instead of SQLite. One shared 2-second host sampler per Pi runs only while at least one Pi owner has the Hardware pane visible in a foreground browser tab; hiding or closing the last visible viewer stops sampling and clears the in-memory history. [[telemetryreadme:7-11]] [[panes:61-63]]

### Updating the checklist without changing system instructions (`rcarmo.plan`)

`rcarmo.plan` stores the shared checklist in a session-scoped Durable document (`SessionPlanDoc`) and leaves its system instructions unchanged so it never unnecessarily alters the leading prompt. Once the plan is `adopted`, `GenerationTask.beforeRequest` compares the rendered checklist against the last visible `PlanContextEntry` contribution in that conversation; if the text differs -- or no visible contribution exists after a reset or compaction -- the hook appends a fresh full-checklist snapshot entry. [[planreadme:19-28]] [[planreadme:56-62]] [[planwrk:88-107]] [[planwrk:540-575]]

Because Durable has already frozen the current request before running `beforeRequest`, the hook commits the entry (verifying inside `conv.commit` that the generation task is still active on `LiveDoc.run` and `latestEntryId` matches the observed tail) and returns `{ messages: [...request.messages, snapshotMessage] }` as well; after eight competing transcript advances, the request proceeds without the new snapshot and the next request tries again. Separately, a person's **Save and send** checks `expectedRevision` (plus `expectedMarkdown` on proposal drafts), updates `SessionPlanDoc` and admits the user input (`whenBusy: "steer"`, keyed by `requestId` for idempotency) inside one commit. [[planwrk:110-115]] [[planwrk:576-605]] [[planwrk:764-808]]

| Extension mechanism | Host contracts and bounds | Isolation and failure consequence |
|---|---|---|
| Remote machine (`rcarmo.hydra`) | `MachineHosts`, `MachineEnvs` (`≤ 32` worker pool entries incl. closing; `5 s` first-bind deadline) | Broker unlinks random Unix socket on first connect (`10 s` setup limit), checks `Work` and pairing generation, and closes grants on broker abort; worker drops connection if `Targets` leaves `live` |
| Delegated provider (`rcarmo.steward`, experimental) | `ModelProvider` (`≤ 512` direct, `≤ 512` routed `Auto`), `StewardProxy` (`≤ 32 MiB` transcript), server-only `StewardMasking` | Private local worker starts once after provider-free check; restart ends active calls; adapters stay trusted for internal cloud credentials |
| Ledger, spool & sampler (`rcarmo.usage`, `rcarmo.telemetry`) | `ledger.sqlite` (`30 d`; re-bill flag `≤ 5 min` after `≥ 4,096` tokens at `≥ 60%` size, `≥ 50%` uncached+write, `< 25%` read); WAL `usage.sqlite` (`30 d`, `10 MiB` FIFO spool, `16 MiB` query limit, no redirects) | Turn counters and export batches use dedicated SQLite files; transient `2 s` hardware sampler stops and clears when last foreground owner leaves |
| Checklist snapshot (`rcarmo.plan`) | `SessionPlanDoc` (`≤ 64 KiB`, `≤ 512` tasks, 1 active), `GenerationTask.beforeRequest`, `PlanContextEntry` | Appends + mirrors full snapshot when absent or changed (up to 8 attempts, else next request retries); `submit` commits revision-checked plan + `whenBusy: "steer"` input |

<!-- fig id=fig-blueprints title="Extension blueprints: Hydra transport broker, Steward proxy, Plan hook and Gitea review queue" tag="source-derived · extension blueprints" source="hydrareadme hydraconn hydrabrk hydrawrk stewardreadme stewardwrk usagereadme telemetryreadme planreadme planwrk giteareadme giteacomm" claims="C72 C73 C74 C75 C76" -->
![Extension blueprints: Hydra transport broker, Steward proxy, Plan hook and Gitea review queue](figures/blueprints.json)

**The calling worker does not need the authority to complete every operation it requests.** Hydra issues a single-use grant for each worker transport start, Steward delegates an approved model request to a private worker, Plan leaves the existing prompt prefix unchanged when adding a checklist snapshot, and Gitea requires a Pi owner to authorise publication.

## Outbound remote machines in rcarmo.hydra

<!-- sec id=as-hydra deck="Hydra connects remote machines over outbound Iroh links: the Pi server controls worker channels, while separate guest accounts hold the link identity and execute commands." claims="C71 C72 C80 C81 C82 C83" -->

`rcarmo.hydra` adds remote Linux machines (plus separate rooted-Android Termux and ADB support) to Pi Roam without requiring an SSH server, a shared IP network or Radius. The guest dials out to a parent process beside the Pi server: relay-enabled routes bootstrap over HTTPS and upgrade to a direct IPv4 or IPv6 QUIC path where UDP permits, while legacy direct routes use a fixed UDP address and `relay-only` disables IP transports. The pinned endpoint key authenticates the parent independently of the route, and a relay can observe endpoint IDs, network addresses, timing and traffic volume without reading the pairing ticket or command stream. The guest establishes the connection, while Pi initiates execution streams over it; Hydra provides neither general IP routing nor TCP port forwarding. [[hydrareadme:1-30]] [[hydratools:1-24]]

### Machine interface binding and guest account separation

Implementing `pi.environments.machine` gives Hydra workspace-scoped `See`, `Use` (evaluated `here` at the place opened through) and agent `Work` permissions without a machine-specific Share sheet, while `server.ts` enables device-policy restrictions ([Section 1.1](#ia-places)). Creating a Hydra machine checks that the person is a Pi owner allowed to make the kind at that workspace; issuing invitations or revoking a pairing additionally checks the machine's Editor-level `pair` tick, so non-owner Editors can inspect settings without pairing hosts. [[machines:10-32]] [[hydracontract:29-54]] [[hydrasrv:63-84]] [[hydrasrv:214-276]]

Hydra binds its lifecycle into `MachineKeeper` ([Section 2.4](#mx-env)). Creating a machine allocates a private `0700` slot folder named by the first 32 hexadecimal characters of the SHA-256 of the machine ID; `status` combines pairing state with `machineStatus`, while non-person callers receive `"unavailable"` for `linkPath` and non-owners receive `0` for `pairingRevision`. Revocation closes worker channels before calling `reconnectMachine`, deletion calls `machineGone` before removing the slot folder, and the worker facet registers the Hydra kind with the harness and supplies its execution methods through `MachineEnvs`. [[hydragrants:7-11]] [[hydragrants:64-86]] [[hydrasrv:214-290]] [[hydrawrk:136-230]]

| Component and OS account | Socket or filesystem boundary | Role in the Machine and pi-env stack |
|---|---|---|
| Pi server `MachineConnector` (Pi user) | Dials `<PI_HYDRA_DIR>/connect` (5 s connect timeout); writes `<32-hex-slot><32-hex-token>\n` | Shared `MachineHost` (`RemoteExecutionEnv`, `keptTerminals`, `connectionFetch`, `placedFolder` home, `remoteUploadsDir`) |
| Worker and server admission broker (Pi user) | Worker holds `Targets`; server broker creates a Unix socket with a random 32-character hexadecimal name in a private temporary directory (`backlog: 1`, 10 s setup timer) | Worker writes `<token>\n`; broker checks `Work` and `pinVersion`, unlinks socket on first connect, writes `<slot>` to `connect` and relays the stream |
| `pi-roam-hydra parent` sidecar (Pi user) | `0700` `PI_HYDRA_DIR` (Pi plugin locks the directory inode via `/usr/bin/flock` with a 5 s wait); `0700` `connect` socket | Admits Iroh links (≤ 32 handshakes; 16 pinned + 16 newcomer post-auth slots, 1 pending per key) and sweeps active pins |
| Guest `pi-hydra.service` (`pi-hydra-link`) | `/var/lib/pi-hydra-link` (`UMask=0077`, `ProtectHome=yes`, `ProtectSystem=strict`, no capabilities); dials `/run/pi-hydra-env.sock` | Holds the guest's private key and pinned parent public key outside the execution account; maintains the outbound Iroh link |
| Guest `pi-hydra-env@.service` (`pi-hydra` or chosen non-root user) | `0600` `Accept=yes` systemd socket (`pi-hydra-env.socket`); `ExitType=cgroup`; `run-env` wrapper | Rejects UID 0 and `.pi-hydra-rebind-closed` (comparing UID/GID when two arguments are passed), validates 32 lowercase hex token chars and `exec`s `pi-env serve` |

The Pi server, session workers and Hydra parent share a trusted operating-system account: the server controls which workspace agents obtain a channel, though local sockets do not isolate processes running as that account. When `supervise.sha256` is present, Pi verifies an owner-controlled parent binary (one hard link, no group or other write bits and no set-ID bits) against that local file checksum before executing the verified descriptor on relay-capable routes -- pinning the local file after the operator has independently verified the release. [[hydratools:49-58]] [[hydratools:76-79]] [[hydrasup:25-70]] [[hydrasup:90-129]] [[hydragrants:12-41]]

The Linux guest separates link identity from command execution across two unprivileged accounts. One account (`pi-hydra-link`) maintains the encrypted connection, while a private systemd socket starts a separate `pi-env` service under `pi-hydra` (or a configured non-root user) for each stream, so commands run with that account's filesystem permissions without access to the link's private key. Setting `ExitType=cgroup` allows detached `pi-env hold` terminal processes ([Section 2.4](#mx-env)) to outlive `pi-env serve` across disconnects while processes stay in the unit, though an explicit unit stop or host reboot still ends them. [[hydrareadme:21-34]] [[hydrasvc:1-25]] [[hydrasock:1-12]] [[hydraenvsvc:1-19]] [[hydrarunenv:1-17]]

<!-- fig id=fig-hydra-topology title="Hydra two-host topology, channel brokering and guest privilege split" tag="source-derived · Hydra architecture" source="machines hydracontract hydraconn hydrabrk hydrawrk hydratrans hydrasup hydragrants hydrametrics hydratools hydrasvc hydrasock hydraenvsvc hydrarunenv" claims="C72 C80 C81 C83" -->
![Hydra two-host topology, channel brokering and guest privilege split](figures/hydra-topology.json)

**The guest connects to the parent, whereas the parent initiates execution.** The server and session workers use separate local connection paths within the Pi account, while on the guest a different operating-system account runs commands from the account holding the link identity.

### Pairing and agent-assisted provisioning

Manual pairing acquires the directory lock, verifies owner pairing authority, reads the parent's public key and `distribution` settings, refuses if `<slot>/peer` or an active provisioning lease exists, and publishes a single-use invitation for the operator to run or paste on the target host. Agent-assisted provisioning (`Provision`) instead raises `ProvisionReview` in the owner's **Inbox**: the owner needs pairing authority on the Hydra machine and the requesting worker needs `Work`, while native-host delivery additionally checks the owner's `Use` and worker's `Work` on a distinct transport machine and profile delivery requires a session-matching profile in `<PI_HYDRA_DIR>/handoffs/`. [[hydrareadme:21-56]] [[hydrainvite:56-204]] [[hydraprov:134-176]] [[hydraprov:217-221]]

Owner approval binds the exact reviewed target -- rechecking before dispatch that a native transport still uses the same connection and connection session, or that a handoff profile kept its reviewed revision and workspace. The server writes a durable `.provisioning` lease and invitation before making one delivery attempt (using the native machine installer, or passing a handoff profile's script on descriptor 3 and the installation block on standard input) and attempts to retire its ticket and lease afterwards without repeating an uncertain dispatch. The guest downloads the archive by filename against the expected digest from `distribution` (sending no invitation to the mirror), creates or reuses its link identity while pinning the parent's public key, and claims the slot so the parent pins the guest key in `<slot>/peer`. [[hydrareadme:71-75]] [[hydratools:27-47]] [[hydratools:74-86]] [[hydrainvite:56-76]] [[hydrainvite:144-161]] [[hydrainvite:205-292]] [[hydraprov:48-115]] [[hydraprov:254-367]] [[hydrahoff:198-261]]

### Server and worker connections

On the server, `MachineKeeper`'s connector dials `connect` with `<slot><token>\n` and wraps the resulting stream in `RemoteExecutionEnv`, `keptTerminals` and `connectionFetch`. On each session worker, a host-scoped pool keyed by `(machine, workspace)` holds `Targets`, rechecking `target.check()` on every lookup and closing its pooled `Connection` immediately if the live `Targets` admission drops. [[hydraconn:13-47]] [[hydratrans:1-61]] [[hydrawrk:48-132]]

The server broker reserves capacity separately for a held target and for each new channel. When a worker starts a channel, `Targets.open` issues a single-use socket path; on first connect, `broker.ts` checks current `Work` and the pinned `peer` generation, unlinks the socket, connects to the parent, rechecks authority and generation, writes `<slot>` and relays the stream while sanitising local paths and tokens from transport errors. [[hydrabrk:9-195]] [[hydrasrv:93-103]] [[hydrasrv:322-380]] [[hydratrans:46-61]]

| Broker quota dimension | Server-wide | Per principal | Per machine | Per workspace and machine | Per principal and target |
|---|---:|---:|---:|---:|---:|
| Target holds (`Targets` objects, incl. teardown) | 128 | 32 | 16 | 12 | 4 |
| Channel grants (`Targets.open`, incl. setup & close) | 256 | 64 | 32 | 24 | 8 |

### Link monitoring and pairing revocation

Non-hexadecimal requests on `connect` inspect the parent without starting `pi-env`: `?<slot>` checks one slot's selected path, `!` reads parent-wide enrolment counters, and `H`, `T` or `W` plus `<slot>` reads hour, day or week link history. On the server, `reportFollowers` shares `H`/`T`/`W` history queries across admitted viewers (people with `Read` on the machine, or session workers with `Work` in their own session via `rcarmo__hydra__link__read`) and discards cached reports when a subscription or refresh detects a changed pairing generation. [[hydrareadme:57-80]] [[hydratools:90-132]] [[hydrametrics:56-208]] [[hydrasrv:292-321]] [[hydrawrk:140-178]]

A revocation applies only to the pairing the owner reviewed, preventing an obsolete confirmation from revoking a replacement host. The server checks the owner's observed revision and captures the pairing generation; under the directory lock, it verifies authority and generation, removes outstanding invitations and synchronises the directory, then repeats both checks before removing `peer` and `history.v1` -- ensuring an interrupted revocation cannot leave a usable invitation for the retired host. It then closes local worker channels and resets the shared server connection while the parent's periodic sweep terminates links whose pin is gone. [[hydragrants:89-123]] [[hydragrants:140-176]] [[hydrasrv:63-84]] [[hydrasrv:105-115]] [[hydrasrv:239-263]]

| Workflow or control channel | Timing, size and quota bounds | Operational and security guarantee |
|---|---|---|
| Invitations, leases & handoffs | 10 min `invite` and `.provisioning` lifetime; separate owner review and install timeouts; ≤ 32 handoff profiles (≤ 32 KiB JSON, ≤ 16 KiB script, ≤ 64 KiB `runHandoff` block) | Approval rechecks reviewed connection/session or profile revision; uncertain dispatches are not repeated and can settle as `unknown` until verified |
| Parent handshake & claim | ≤ 32 concurrent QUIC handshakes; 3 s newcomer pairing-frame deadline after handshake; 10 s admission + ack budget (≤ 1 s final check, claim and ack); 250 ms pin sweep (≤ 128 active pins when filesystem is responsive) | Admission deadlines release stalled newcomer slots, though handshake saturation can still delay any connection; if ack is lost after disk commit, the newly pinned key can reconnect |
| Worker pool & channel broker | ≤ 32 worker pool entries (incl. closing); 5 s first-bind and check deadlines; 5 s local `stream()` connect timeout; 10 s broker grant-establishment timer | `Work` loss closes the worker channel; a changed pin invalidates subsequent lookups and connection attempts while owner revocation closes active brokers |
| Diagnostics & rolling history | 36,288-byte `history.v1` (15 s sample: 60 1-min, 96 15-min, 168 1-h records); ≤ 512 shared `reportFollowers` keys (15 s poll, 1 s cooldown, 1.5 s / 32,768-character read limit) | Non-hex prefixes cannot start `pi-env`; subscriptions and refreshes discard cached reports when `peer` inode generation changes |

<!-- fig id=fig-hydra-workflows title="Hydra provisioning, mutual key pinning and pairing revocation" tag="source-derived · Hydra workflows" source="machines hydrareadme hydratools hydrainvite hydraprov hydrahoff hydragrants hydrasrv" claims="C80 C82 C83" -->
![Hydra provisioning, mutual key pinning and pairing revocation](figures/hydra-workflows.json)

**An approval authorises one installation attempt against the reviewed target.** The guest retains its identity after pairing, while revocation durably removes outstanding invitations before rechecking and removing the old pairing and closing its channels.

## Collaborative UX and Elanor integration

<!-- sec id=as-ux deck="The lifetime of the shared record determines which interface a plugin opens: a session pane follows a conversation, a workspace Thing stays available independently and an Inbox request waits for a decision." claims="C48 C49 C50 C75" -->

Choosing the right browser surface (`DESIGN.md` and `PANE-CAPABILITIES.md`) starts from who owns the state and how long it lives:

- **Session side panes** (25 panes across the catalogue, such as `Plan` and `Gitea Tracker`) mount beside a conversation via host `Shows` without starting remote shells or mutating files on open. [[catrules:64]] [[panes:3]] [[design:21-25]]
- **Workspace `Thing` views** (`System Map` and `Webhooks`) back shared objects opened by UUID via `pi__things__workspace__open` and persist independently of any single session. [[catrules:64]] [[panes:3]] [[panes:13]]
- **File viewers and path-addressed editors** (`Editor` and `Flint`) target canonical `(machine, path)` pairs: human `Read`-only access is restricted to permitted session folders, human `Use` or agent `Work` enables broader reach, and agent mutations in dedicated editors require a session-local grant plus path-bound SHA-256 revision checks (`shared/file-revision`, which serialises plugin writes and catches stale revisions without creating a kernel lock against external processes). [[panes:24-36]] [[panes:53-55]] [[panes:72-76]] [[shared:57]]
- **Conversation, Inbox and personal settings** avoid unnecessary panes: `rcarmo.decisions` posts structured choices directly in the transcript and Inbox, `rcarmo.hydra` and `rcarmo.syncthing` pair their monitoring panes with separate owner Inbox approvals, and `rcarmo.turnstile` lives solely in personal settings. [[panes:3-8]] [[panes:40]] [[panes:47]] [[panes:51]]

Opening a view, submitting a message and approving an external change require distinct permissions.

### Closing a pane

New worker close tools return `{ requested: true }` (while legacy tools such as `rcarmo.plan`'s return `{ closed: true }`); both acknowledge delivery of the request, never actual DOM closure. Receiving views match exact Thing IDs or decoded `(machine, path)` routes (`shared/pane-close`) and apply plugin-specific guards -- skipping tabs with an unsaved `Plan` draft, an open `Editor` property form or an active `Gitea Tracker` review -- while `shared/draft-keys` keeps an `Escape` press in one split pane from clearing an adjacent pane's draft or search. [[catrules:65-66]] [[panes:11-14]] [[panes:27-29]] [[panes:37]] [[shared:45]] [[shared:62]] [[planreadme:85]]

### Sharing a snapshot

Opening a pane grants zero agent data access. Through `shared/send-to-agent`, each owning plugin chooses the bounded fields its preview may include (for example, `Usage` omits model routes and instance names, whereas `Gitea Tracker` shares a reviewed public URL only after a public observation on the current server run under an hour old and a fresh unauthenticated check on submit) and checks source access and conversation `Send` independently. Submitting a snapshot exposes those fields to readers of the target conversation even if they lack source access: a direct send queues a follow-up turn, while posting to chat waits for the next digest without starting a turn. [[catrules:67]] [[panes:17-20]] [[design:37-40]] [[usagereadme:33-35]] [[giteareadme:83-87]]

### Approving a remote write

External writes separate agent proposals from human execution. In `rcarmo.gitea`, an admitted session worker holding `Read` submits a comment through `CommentProposals` and receives a uniform `commentRequested` acknowledgement that does not disclose whether repository scope, vault state or the four-proposal session quota accepted it; accepted proposals live in memory for up to ten minutes (dropped on restart, reconnect or tracked-repository changes) under a `commentAccess` lease that watches `SessionAccess`, `Workspace.info`, agent identity and 10-second archive polls, closing permanently if authority drops. [[giteareadme:79-87]] [[giteacomm:43-126]] [[giteacomm:170-205]]

A Pi owner holding both session `Read` and `Send` (`CommentReviews`, which additionally watches `OwnerAccess`) previews the exact literal Markdown text without rendering links or images. On **Post comment**, the server re-verifies the Gitea account, repository visibility and unlocked item state before posting once; an uncertain result is never retried automatically because Gitea may already have published the comment, so the owner checks the remote item first. Separately, `rcarmo.hydra` routes host provisioning through an owner Inbox request, delivering the verified setup archive after approval while keeping the single-use 10-minute pairing invitation out of chat. [[hydrareadme:39-47]] [[giteareadme:79-82]] [[giteacomm:29-35]] [[giteacomm:207-271]]

For controls and styling, plugins use native Pi Roam and Elanor components (`TitleRow` from `/v1/web` and `WorkingMark` from `/v1/web/transcript`) directly and extract `shared/*` modules (`viewport` and `resource-dashboard`) only when two or more plugins share concrete interaction logic, binding colours to semantic CSS tokens (`color-scheme: light dark`) under contributor rules requiring theme switches to preserve focus and drafts. [[catrules:33-58]] [[shared:7-22]] [[design:41-45]] [[panes:29]] [[panes:40]] [[panes:47]] [[panes:61-71]]

| State owner | Synchronisation method | What stays local |
|---|---|---|
| Worker document or server Thing (`Plan`, `System Map`, `Webhooks`) | View follows the owning worker or server object through a live Chord reference | Unsaved drafts, camera pans and send previews stay per-tab |
| Workspace file on a machine (`Editor`, `Flint`, `Kanban`, `Mindmap`, `Draw.io`) | `noFollow` UTF-8 reads and SHA-256 revision checks (`shared/file-revision`) | Conflicting saves keep the draft open for reviewed overwrite; close requests skip dirty or saving tabs |
| Scoped read sharing (`Usage`, `Proxmox`, `Portainer`, `Hydra`) | Reader-scoped page cache (`Usage`, `60 s` / ledger rev) or server-coalesced target refresh (`Hydra`, `1 s` pause) | Chart window defaults, hover highlights, pins and filters |
| Human-approved remote write (`Gitea Tracker`, `Syncthing`, `Hydra` provisioning) | `Gitea Tracker` 10-minute watched session lease or separate owner Inbox approval (`Syncthing`, `Hydra`) | Literal preview inspection; uncertain remote writes require manual verification instead of auto-retry |

## Operational envelope, failure modes and architectural trade-offs

<!-- sec id=as-strain deck="Pi Roam separates server state, session execution, script sandboxes and remote processes so a failure can interrupt work without destroying committed state." claims="C15 C20 C33 C77 C78 C79 I1 I2 I3 I4" -->

The server, session workers, Code Mode sandboxes and remote execution daemons have separate lifetimes. A script can exhaust its heap allowance without ending its worker, a worker can exit while its committed conversation stays available, and a detached remote shell can continue after its client disconnects. Recovery depends on what was stored before the failure: the limits and matrices below distinguish operations that wait, operations that fail and operations that can safely resume.

### Operational timers and resource bounds

The limits below govern individual operations, streams and sandboxes; they do not impose a global memory or execution-time ceiling across the server or worker processes. Unbounded dimensions are explicit: Code Mode has no separate CPU cap beyond an optional script deadline, Chord has no general plugin-install timeout, Durable leaves nested tool-call depth uncapped, and `pi-env http` imposes no response-body duration limit once the response head arrives, relying on its per-response credit window instead. [[chord:297-304]] [[durable:396]] [[harness:564-566]] [[pienvhttp:56-77]]

| Subsystem | Limit, default or threshold | Operational consequence |
|---|---|---|
| Sign-in & OAuth (`pi.sign-in`, `pi.auth`) | 10 min single-use owner link (per Pi) and device link (one live per person); 10 min external sign-in attempt; 15 min completed sign-in awaiting adoption | Minting a new link in its scope invalidates the prior one; starting a new sign-in attempt drops the preceding unclaimed credential, and server restart or reloading Auth or the flow's plugin discards unclaimed credentials in memory [[signin:55-59]] [[auth:12-14]] [[auth:50-57]] |
| Chord holds & reload drain | 60 s default `host.get`/`ctx.get` readiness wait; 5 s default `reloadDrainTimeout` (at most `closeTimeout`) on a superseded attempt | Getters wait across transient states and reject at once when broken or denied; calls still running on the old attempt past the drain bound end as `released` [[chord:297-304]] [[chord:1368-1418]] [[chord:4068-4069]] |
| Session workers (`pi.runner`, Durable) | 60 s startup cap; 5 min idle exit; 5 s lost-link grace; 1 s to 10 min crash backoff (repeated if link drops again within 60 s of recovery); default restart limit: 5 interruptions (configurable, including infinity) | Idle workers exit while keeping `pi.sessions.agent` browsable; five interruptions without a new committed task state return `restart_limit` on a replay-safe tool or fault a custom task, while model requests follow their own retry policy [[runner:9-30]] [[durable:265]] [[durable:341]] |
| Turn assembly & Code Mode (`pi.harness`, `pi.tools`) | 5 s `LOADING_MS` grace on loading session-workspace or agent references; 64 MiB QuickJS heap limit; configurable defaults of 10,000 script output tokens (`≥ 1 MiB` `tools.bash()` floor) and 2,000 lines / 50 KB on direct `read`/`bash` | Reloading session or agent references retain installed tools for up to 5 s, whereas a failed or denied reference withdraws them immediately; exceeding 64 MiB fails that script isolate without ending the worker [[harness:248-252]] [[harness:564-572]] [[harnessreadme:16-20]] [[codingtools:14-16]] [[codingtools:42-45]] |
| Prompt-cache warming (`pi.providers`) | At most 60 min from the original request; tightens to at most 30 min from that request once a top-level run ends (subagent warming ends with its run) | Sends a 1-token refresh only when estimated cache savings exceed refresh cost; any context or model change, failure, reload or loss of `Use` stops warming without retry [[providers:99-103]] [[target:3094-3116]] |
| `pi-env` framing & sessions | 16 MiB max frame (results with `> 64 KiB` payload queue behind output); 5 s pings and 30 s silence session exit; 4,096 open handles (`EMFILE`); 4 MiB unsent-output backpressure threshold on unwindowed commands | Slow links delay large read results instead of control frames; unwindowed commands slow the producer above 4 MiB unsent, and a 30 s silence timeout ends that execution session while a `pi-env agent` keeps serving other channels [[pienvproto:29-84]] [[pienvproto:159-163]] [[pienvagent:178-188]] |
| `pi-env` kept terminals & HTTP | 4 MiB retained output per kept terminal (24 h expiry after an unclosed program ends; up to 8 agent terminals per session); configurable 30 s default HTTP head deadline (excluding slot wait; `≤ 64` concurrent requests; 1 MiB per-response credit window) | Detached holders let slow terminal viewers skip ahead without blocking the shell (subject to Windows job and `KillMode=control-group` limits); unread HTTP bodies pause at the credit window on the remote host [[terminals:43-47]] [[terminals:84-87]] [[pienvproto:220-258]] [[pienvproto:295-298]] [[pienvhttp:56-94]] |
| Collaborative content & review diffs | 2 MiB UTF-8 Markdown server write; 2 MiB per HTML widget version and 1 MiB shared `pi.state` JSON (10 s default / 60 s max `run` response wait); 5,000 Canvas items and 200,000 pencil points; 15 s Git read without optional locks and 4 MiB diff-stream lag cut | Limits individual writes, versions and patch transfers; slow diff consumers disconnect at 4 MiB behind instead of growing per-connection buffers [[target:6716-6719]] [[canvas:92-99]] [[widgets:42-47]] [[widgets:100-105]] [[git:25-41]] [[vcs:100-105]] |

### Failure modes, replay boundaries and migrations

A lost reply does not establish whether an external operation took effect. Replay safety is distinct from end-to-end exactly-once execution across three layers: [[durable:391-395]] [[durable:432-436]] [[target:905-919]] [[pienvhttp:126-136]] [[giteareadme:79-81]]

| Mechanism | What survives or prevents repetition | Caller or tool responsibility |
|---|---|---|
| Durable tool replay | Reuses committed nested-call results; reruns interrupted calls only when declared `replay: "safe"` | A replay-safe tool with external side effects still supplies its own idempotency key |
| Shared text (`IdList`) | Recognises accepted browser batches under active membership so retries do not apply twice | If membership expired, the client drops earlier attempts whose outcome is unknown while retaining later local edits by position |
| External HTTP or machine call | Fails lost `pi-env`, HTTP or Gitea write calls without automatic transport retry | Caller or owner inspects remote state before repeating a non-idempotent write |

Derived indexes and one-time credentials follow separate recovery rules. Because `server/search.sqlite` is updated independently of worker Durable stores, reopening a conversation trims any indexed tail beyond Durable's recovered end, though reused entry IDs or missing conversations can leave stale matches that the trim cannot detect [[sessions:290-302]]. Likewise, a completed external sign-in credential is consumed once: a mismatched adoption request leaves it available, whereas once consumed the attempt cannot be reused -- after an interrupted write, the consumer checks which credential was selected before requesting another sign-in [[target:3209-3220]].

| Failure or migration class | Runtime detection and fence | Recovery and operator boundary |
|---|---|---|
| Write & transcript contention | Workspace, thing and role mutations share one `ThingsStore` commit line (a subtree archive holds the line for its full commit); worker `Plan` `beforeRequest` checks active generation and `latestEntryId` up to 8 attempts | `ThingsStore` persists `made`/`deleted`/`workspaceGone` jobs in the commit and retries them, so handlers must be repeat-safe; Usage counters, Telemetry queues and `search.sqlite` use separate stores while hardware samples stay in memory [[things:232-246]] [[things:300-305]] [[sessions:272-299]] [[usagereadme:45-47]] [[telemetryreadme:7-11]] [[telemetryreadme:39-45]] [[planwrk:110-115]] [[planwrk:566-605]] |
| Link partitions & process crashes | Chord waits for `pong` before re-admitting a hold after route denial and rejects unsent queued calls as `unavailable` when a hold enters `loading` (forwarded calls stay outstanding); `pi-env` ends an execution session on EOF or 30 s silence | Committed `sleep`/`wait` calls remove the need for a live worker; lost `pi-env` calls fail without replay, file watchers reopen on the next daemon with `overflow`, and detached `pi-env hold` shells survive ordinary disconnects [[chord:612-623]] [[chord:639-655]] [[durable:400-436]] [[pienvproto:72-84]] [[pienvproto:220-258]] [[pienvsem:90-92]] |
| Model revision & refresh races | Configurable providers check `authorize({ model, revision })` (`stale` on definition change) and serialise one credential refresh at a time per model provider | Worker fetches the updated model definition and retries once within its request budget, whereas a key-only rotation resolves against current config [[target:2917-2937]] [[harness:625-639]] |
| Plugin rollout (`Apply`) | `Apply` orders `server → workers → pages`, marking committed switches not yet delivered to every host `owed` and keeping prior code on build failure | To avoid a cross-host version gap, deploy a provider that accepts both contract versions, then update consumers in a second `Apply` [[plugins:206-208]] [[target:9608-9615]] [[chord:4048-4074]] |
| Store schema mismatch | Every persisted table, Durable document and kind increments its version on schema change; Chord refuses a stored definition that changed without a version increment and marks its owning object `broken` | Base `ThingsStore` mismatches stop startup; plugin updates take no automatic pre-migration restore point, so migrations must test opening prior stores [[plugins:617-621]] [[data:3-8]] [[backup:82-85]] |
| Vault keys & backup restore | Vault rotation or migration re-encrypts `Secrets` without deleting prior keys; `pi.backup` catches up two cold workers at a time (30 min doubling to 1 d backoff) | Backups spanning a vault migration may need both keys; repeated catch-up failure for 7 d stops that session's uploads (`catch_up_failed`), and `restore-carry-overs` reapplies the new Pi's browser sign-ins, vault, Global logins and SSH hosts (with trusted keys) over restored data [[providers:108-110]] [[ssh:73-74]] [[secrets:10-62]] [[target:6327-6336]] [[backup:17-85]] |

<!-- fig id=fig-strain title="Failure effects, surviving state and recovery boundaries" tag="source-derived · failure domains & recovery" source="runner durable things chord data plugins pienvproto pienvsem target ssh secrets backup harness" claims="C20 C77 C78 C79 I1 I4" -->
![Failure effects, surviving state and recovery boundaries](figures/strain.json)

**A failed operation and lost state are different outcomes.** A script that exceeds its heap limit stops without ending its worker, Durable retains committed work when a worker exits, and a detached terminal can continue running after the connection closes.

### Architectural trade-offs for system designers

| Design choice | Guarantee gained | Cost and compensating pattern |
|---|---|---|
| Serialised `ThingsStore` commit line | Commit-time permission and tree validation with synchronous `World` updates before the write resolves [[things:232-242]] | Subtree writes hold the commit line for their duration [[things:300-305]]; high-rate counters, export queues and search indexes use separate stores [[sessions:272-299]] [[usagereadme:45-47]] [[telemetryreadme:39-45]] |
| Workspace role rungs + member omission | Removes repeated permission checks on the admitted target's own members [[target:70-72]] | Cross-object handlers still verify authority on the second target [[plugins:482-485]], and the base installs no default human approval gate [[target:10581-10582]]; plugins add `beforeTool` sleeps, `Steward` delegation or owner review queues [[harness:423-436]] [[stewardreadme:11-19]] [[panes:29]] |
| Per-Pi role graph, vault & OAuth MCP | Workers cannot open `Secrets`; server resolves request authorisation while owners preserve the original vault key material [[secrets:20-55]] [[target:2917-2937]] | Each Pi evaluates its own role graph and vault [[overview:14-16]] [[signin:78-79]], and `mcp.json` files refuse static credential headers [[mcp:9-19]] [[mcp:149-158]] [[target:2636-2638]] [[target:2651-2655]] [[target:2670]], requiring bridges or explicit peer grants across boundaries |
| Separate server, workers, VMs & `pi-env` | Independent worker lifetimes [[runner:9-30]], Durable checkpoint recovery [[durable:94-99]], live plugin reload [[chord:4068-4075]] and detached terminal survival [[pienvproto:220-258]] | Additional process, IPC and conditional QuickJS/`pi-env` overhead [[readme:3-11]] [[harness:564-570]] [[pienvproto:295-298]] |
