# Preview files and watch changes

When someone wants to inspect a model, diagram, document or HTML scene as it changes, reuse a named Viewer tab. Use a directory listing when they need to choose among files.

## Choose a slot

Inspect `api("rcarmo__viewer")` in Code Mode. Check machine and path access before showing a file to the session.

- `rcarmo__viewer__view__open({ path, slot: "preview" })` updates the default preview. Use a second slot to compare versions. Check the returned path, machine and revision. The person sees the preview only if their own session and file access permits it. The pane reads up to 32 MiB per file.
- `rcarmo__viewer__view__files({ path, filter, depth })` shows a directory even if it contains `index.html`. All three fields are optional. The defaults use the working folder and the `files` slot.
- Watch checks the main file while the browser tab is visible. Pass `watch: false` to `open` to disable it. After changing a linked asset, call `rcarmo__viewer__view__reload({ slot })`. Scope `rcarmo__viewer__view__close({ slot })` the same way. Omitting the slot targets all Viewer panes.

## Isolate HTML scenes

Confirm the scene is safe to show. Use a dedicated folder without private assets. Anyone holding the temporary URL can read permitted assets below that folder for up to two hours. Never share the URL. Use `rcarmo__viewer__view__vendor({})` for the installed Three.js import map and exports.
