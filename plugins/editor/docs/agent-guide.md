# Show a file at a specific line

When discussing a change or an error, open the relevant source line beside the conversation. Editor tools control session tabs. They cannot read a draft, apply a patch or save a file.

## Open the right file

Inspect `api("rcarmo__editor")` in Code Mode. For example, `rcarmo__editor__open({ path: "src/app.ts", line: 42 })` shows the file to session viewers. The optional line starts at 1. Relative paths use the conversation’s working folder. For another machine, pass its `machine` ID and an absolute path. Check the returned machine and path.

Each viewer needs Read access to the machine and access to that path. Editing requires Use, write permission on the file and UTF-8 text up to 2 MiB; each read rechecks that permission. To discuss unsaved text, ask the person to select a short excerpt in **Source** and review **Send to Agent** for sensitive details.

## Protect local drafts

A conflicting save keeps the draft. Ask before suggesting **Reload disk**, which discards edits, or **Overwrite remote**, which replaces the conflicting version after another check. **Revert** restores the last opened or saved text without rereading disk.

Use `rcarmo__editor__close({ path })` for the exact file. This requests closure only. Open property edits, unsaved drafts and saves in progress can keep tabs open.
