# Changelog

## [0.1.17] - 2026-12-28

- Show the last six checklist steps in the conversation preview and count omitted earlier steps above them.

## [0.1.16] - 2026-12-27

- Show a read-only Plan checklist after a successful Plan tool update in the conversation. The card follows the current revision, groups up to six steps by existing Markdown headings and keeps the in-progress step visible.
- Keep an open draft when changing the Plan pane preference.

## [0.1.15] - 2026-12-26

- Patch tasks in place without rewriting fenced examples, headings or surrounding prose. Add sibling tasks outside the anchor’s notes and children. If removing a task would orphan that content, use an exact Markdown edit.
- Limit new plans to 512 tasks and task labels to 4,000 characters, and cap edit and patch batches at 256 operations. Older plans still show all task statuses and can be shortened without resetting them.
- Stop retrying a checklist context update after eight competing commits.

## [0.1.14] - 2026-12-26

- Add an agent guide for `rcarmo.plan:agent-guide` in Pi Roam’s built-in Docs.

## [0.1.13] - 2026-12-26

- Show the agent the restored checklist on the next request when you undo a change. After a conversation reset or a context edit removes the checklist, Plan adds it once to the new history.

## [0.1.12] - 2026-12-26

- Show progress while loading the session plan.

## [0.1.11] - 2026-12-26

- Fix the installed web build so Pi Roam can load the shared source editor.

## [0.1.10] - 2026-12-26

- Restore Markdown highlighting for headings, links, code and all three checklist states when installed through Pi Roam.

## [0.1.9] - 2026-12-26

- Highlight `[ ]`, `[-]` and `[x]` in the Markdown editor using the same status colours as the checklist. The markers remain editable and change colour as you type.

## [0.1.8] - 2026-12-26

- Add **Save and send** to the source editor. The plan and continuation request are committed together; a stale revision or rejected request leaves the draft intact.
- Review and confirm the exact shared revision before overwriting it.
- Preserve drafts in background tabs and skip panes with unsaved edits on agent close requests.

## [0.1.7] - 2026-12-26

- Confirm before replacing the session plan with the default checklist. If someone changes the plan while the question is open, review the new revision before resetting it.

## [0.1.6] - 2026-12-25

- Use shared tab matching for pane-close events. Requests still affect only this plugin’s closable tabs in the receiving area.

## [0.1.5] - 2026-12-25

- Expose a labelled progress bar with the completed item count and percentage. An empty plan shows zero progress.

## [0.1.4] - 2026-12-24

- Added `rcarmo__plan__pane__close` so agents can close the **Plan** pane in the current session.

- Match Editor’s Markdown syntax colours in Plan’s source editor while keeping checklist markers and formatting editable.

## [0.1.3] - 2026-12-24

- Added `rcarmo__plan__pane__open` so agents can open the **Plan** side-pane beside the conversation using Pi Roam's `Shows.showPart` pattern.

## [0.1.2] - 2026-12-24

- Replaced the raw `<textarea>` in `Plan` edit mode with Pi Roam's built-in CodeMirror 6 `TextEditor` (`language="markdown"`), giving full-pane Markdown syntax highlighting, undo/redo history, and line wrapping while preserving optimistic revision conflict protection.
- Aligned `Plan` bar placement and button hierarchy with Elanor's `markdown-documents` and `vcs` side-panes (`Reset` and `Edit` / `Cancel` as quiet `tertiary` actions, `Done` and `Send` as compact `secondary` buttons).

## [0.1.1] - 2026-12-24

- Redesigned `Plan` side-pane to match Pi Roam's `markdown-documents` UX: removed individual item card bubbles in favour of flat hairline rows, moved actions into the top bar, and made Edit mode a full-pane borderless Markdown editor with smart `Enter` checklist continuation and `Cmd/Ctrl+S` save.

## [0.1.0] - 2026-12-23

- Added session-scoped `SessionPlanDoc` (`<= 64 KiB`, retaining state across conversation resets and compactions) normalizing 3-state checklist items (`pending` `[ ]`, `in_progress` `[-]`, `completed` `[x]`) with at most one `in_progress` item (#24).
- Added the `rcarmo__plan` Code Mode tool suite (`plan`, `read`, `patch`, `update`, `edit`, `write`, `reset`) and cross-plugin `contract.server.ts` composition helpers.
- Added the splittable **Plan** side-pane (`~side/rcarmo.plan.pane`) with completion progress meter, custom 3-state SVG status glyphs, 1-click item toggling, Markdown edit mode with optimistic revision conflict protection, **Submit to model**, and **Enable plan pane** preference.
- Added prefix-preserving plan context materialization so unchanged turns emit zero duplicate context entries.
