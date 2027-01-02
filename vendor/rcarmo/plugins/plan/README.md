# Plan

Agree the steps with the agent once, then see at a glance what’s finished, what’s in progress and what’s next. Everyone in the session follows the same checklist.

[![Three of six steps complete, one in progress and two pending. The Plan pane shows 50% progress.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/plan-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/plan-pane.png)

## Work through a plan

Open **Plan** from the session’s **+** menu. Anyone with read access can follow progress. You need **Send** access to edit the plan or submit it to the agent.

For example, choose **Edit**, replace the starter items with your own steps and choose **Save and send**:

```markdown
- [ ] Reproduce the upload failure
- [ ] Fix the parser
- [ ] Run the tests
```

The agent continues with the next step, and each status change appears in the pane for everyone in the session.

- Choose **Edit** to replace the five starter items with your own Markdown checklist. The editor highlights headings, links and code, and colours each checklist marker by status as you type. Save with **Done**, `Cmd+S` or `Ctrl+S`. A new or edited plan can contain up to 64 KiB of Markdown, 512 tasks and 4,000 characters per task. Older plans still show every task; edit the Markdown to bring a plan within the limits.
- Click the circle beside a step to cycle through pending (`[ ]`), in progress (`[-]`) and complete (`[x]`). Only one step can be in progress. Starting another returns the previous one to pending.
- Choose **Send** to ask the agent in the pane’s conversation to continue with the next relevant step. In edit mode, **Save and send** publishes your draft and submits the continuation request together. If the agent is busy, the request can steer its current turn at the next step.
- To restore the five starter items for everyone, choose **Reset** and confirm the change. Resetting the conversation leaves the plan intact.

Drafts stay in your pane until you save or send them. A newer shared edit can block saving or sending; your draft stays open. Use **Cancel** to discard it or **Overwrite remote** to review and replace the shared plan. If the pane receives a different revision or different Markdown while you confirm an overwrite or reset, cancel and review the plan again. For ordinary edits the worker checks the revision. For drafts opened from an agent proposal it also checks the exact saved Markdown, even if a replacement kept the same revision. An explicit overwrite checks the replacement you confirmed.

Switching tabs keeps your draft. An agent’s close request skips panes with unsaved edits or a draft being saved. Closing the tab yourself discards the draft.

You can also run **Open plan pane** from `Cmd+K` or `Ctrl+K`. To hide the pane from session menus, turn off **Enable plan pane** in **Your preferences → Plan**.

## Follow progress in the conversation

A successful Plan tool update shows a read-only **Plan** card while that revision is still current. The progress count covers the whole checklist. A newer change anywhere in the session removes the old card.

The card shows up to six consecutive steps under their original top-level Markdown headings. It normally shows two steps before the in-progress step and three after it. Near either end, it shifts to fit as many steps as possible. If no step is in progress, it shows the last six. Counts above and below the list show how many steps are out of view. An ellipsis marks a shortened label.

Choose **Open Plan** to see the full checklist. This focuses an existing Plan tab without changing its draft or conversation. A new tab follows the session view’s conversation. **Enable plan pane** also controls whether the card offers this button. Read access is required to see the card.

## Review a change of order

Ask the agent to propose a new order without changing the saved checklist. Choose **Review in Plan** on the proposal in the conversation. Compare **Proposed order** and **Saved order**, select one and choose **Use in draft**. The options show emphasis, strikethrough and inline code. Links and pictures are text only.

Each person reviews privately. The proposal stays in the conversation, but its button requires a matching saved plan, access to the conversation, Send access to Plan and **Enable plan pane**. Finish any open edit first, even if the buffer is unchanged. An existing Plan tab must point to the same conversation. You can also review a proposal from a subagent’s conversation. The new tab targets that subagent, even when it covers the conversation.

Choosing an order does not save it, tell the agent your choice or start a turn. Use **Done** to save or **Save and send** to save and ask the agent to continue. If two people edit at once, check the shared revision before replacing anyone’s changes.

### Compare your own changes

In **Edit**, move two to six consecutive top-level task lines into a different order. **Review order** appears only if you move complete `- [ ]`, `- [-]` or `- [x]` lines with distinct titles of up to 120 characters. Leave all other text, spacing and markers unchanged. Tasks with attached notes or children are not eligible.

Compare **Current** with **Proposed**, select **Draft order** or **Saved order**, then choose **Use in draft**. Restoring the saved order is one undoable edit. Neither choice saves or sends anything. Use **Done** or **Save and send** separately.

The review closes if you edit the draft, the shared revision or text changes, you lose Send access or a save starts. Closing the review does not discard the draft.

## How the agent follows the checklist

The pane and Code Mode tools share a session document (`rcarmo.plan.session`). The checklist survives restarts and stays available when Pi Roam compacts a long conversation. The worker keeps the system instructions fixed. It appends the checklist when it differs from the last one the agent can see, even if you have restored an earlier version. If a reset or compaction removes the checklist, the worker adds it once to the new conversation history. This lets providers reuse the unchanged prompt prefix.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Tools["`**Code Mode tools**
rcarmo__plan`"]
  Pane["`**Plan pane**
Edit steps · change status`"]
  Doc["`**Session checklist**
64 KiB limit · one active step`"]
  Hook["`**Model context**
New or missing checklist`"]
  Tools --> Doc
  Pane --> Doc
  Doc --> Pane
  Doc --> Hook
```

### Code Mode and plugin access

Use `rcarmo__plan__read` to inspect the checklist, `rcarmo__plan__patch` to add, change or remove several steps and `rcarmo__plan__edit` for exact text replacements. To replace the whole plan, use `rcarmo__plan__update` for structured items or `rcarmo__plan__write` for Markdown. `rcarmo__plan__reset` restores the starter items. Patch and edit batches accept up to 256 operations. Patches target actual checklist items, not code or quoted examples. Adding after a task puts the new item after its notes and children. To remove a task with attached content, use an exact Markdown edit so you can choose what to keep.

`rcarmo__plan__plan` also accepts `action: "propose"` with the saved `expectedRevision` and `order` (for example, `[3, 2]` to swap tasks 2 and 3). The same task limits apply as for **Review order**. It accepts the ordinary Plan actions, including `get` for `read` and `set` for `write`. Pass `expectedRevision` from your read to guard a change against concurrent edits. `rcarmo__plan__pane__open` opens the pane (`~side/rcarmo.plan.pane`); `rcarmo__plan__pane__close` requests a close in current viewers’ panes. Its `closed: true` result acknowledges the request, even if a pane keeps an unsaved draft open.

The worker still accepts the original `SessionPlan` v1 calls from Goals and older panes. Proposal drafts use v2 of the same service. They never fall back to a revision-only save.

Other plugins can inspect progress through `./contract.server`, which exports `SessionPlan`, `readActiveSessionPlan`, `hasIncompletePlanWork` and `nextActivePlanItem`.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.plan
```
