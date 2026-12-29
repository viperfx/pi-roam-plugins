# Quote Actions — Spec

A Pi Roam plugin (`viperfx.quote-actions`) that lets a user select/highlight part of an
AI (assistant) message in the session transcript and act on the selection.

Status: scaffolded from the starter counter (rename/replace that). Installed as a folder
source and live.

## 1. Selection toolbar

- When the user highlights part of an **AI message** (assistant message) in the transcript,
  a floating toolbar pops up near the selection.
- The toolbar has two action buttons:
  1. **Cite** (quote-marks icon)
  2. **Ask in side chat** (chat-bubbles icon)
- Reference: `docs/design/01-toolbar.png`
- The toolbar should only appear for selections within an assistant message (not the user's
  own messages, not arbitrary page chrome).

## 2. Cite

- Clicking **Cite** opens a small popover with:
  - A text area: placeholder "Add an optional comment…"
  - A mic icon (dictation — can be a no-op/placeholder for now)
  - **Cancel** button
  - **Save ⏎** button (primary)
  - **Send ⌘⏎** button (secondary)
- Reference: `docs/design/02-cite-comment.png`
- On **Save**: a small **pill** is added to the composer, inline in the composer input,
  representing the citation.
  - The pill shows a quote-marks icon, the comment text, and a **pencil** icon to edit.
  - Reference: `docs/design/03-composer-pills.png`
  - The pill lives **inline inside the composer text input** (an inline token/chip among
    the typed text), not in a separate tray.
  - The user can **remove the pill with a regular Backspace** (backspace at/after the pill
    deletes the whole pill as one unit).
  - The user can **edit the comment** by clicking the **pencil** icon on the pill (reopens
    the comment popover for that citation).
- (**Send ⌘⏎**: TBD — likely save the citation and submit the composer. Confirm behaviour
  with Viperfx before building; Save is the primary path.)

## 3. Ask in side chat

- **Disabled for now.** Render the button (per the toolbar design) but keep it disabled /
  non-functional. Do not build the side-chat flow yet.

## Open questions for Viperfx

- What should a citation carry when sent to the agent? (the quoted text + the comment +
  which message it came from — a message id / anchor?) Confirm the exact payload the agent
  should receive in its prompt.
- Exact **Send ⌘⏎** behaviour vs **Save**.
- Whether a citation should visually anchor back to the source text in the transcript.

## Build notes

- This touches **page** code (the transcript view + the composer). Read the UI extension
  points doc (`pi:ui-extension-points`) for the tokens/registries/hooks to hook the
  transcript selection and the composer input; `pi:page` and `pi:sessions` ("The
  transcript", composer) for the models. `pi:recipes` for worked examples.
- Dev loop from this folder: edit → `npm run format` → `npm run check` → `npm test` /
  `npm run test:page` → `pi__control__plugins__apply`.
