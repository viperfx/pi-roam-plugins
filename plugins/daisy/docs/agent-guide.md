# Check storage use with Daisy

When someone asks what is using space on a machine, scan it with Daisy and report the total, the method, and the largest entries. Daisy is read-only: it never deletes, moves or changes files.

In the pane, people use **Scan setup** to change the folder, scan options and Follow. The chart stays in place during local drill-down; scan status and warnings sit beside or below it.

## Find a target, then scan

Inspect `api("rcarmo__daisy")` in Code Mode. Call `rcarmo__daisy__storage__targets({})` first: it lists every machine in the session's workspace that implements the machine interface — This device, SSH hosts, Radius and Hydra machines, and future kinds — with access and last-seen status. Then call `rcarmo__daisy__storage__scan({ machine, root })` with a machine id from that list. `root` defaults to `~`, the machine account's home; pass an absolute path for anything else. Optional `depth` (1–12, default 6), `ignoreDefaults`, `extraIgnores` and `oneFileSystem` mirror the pane's controls.

Scanning requires **Work** access on the machine for the calling agent. Without it the scan is refused; do not work around the refusal with a shell. A machine whose status is `unavailable` may still scan — status is last-seen, not a probe — but a failed connection is reported as unreachable.

## Explore segments of a snapshot

Every scan is a snapshot identified by `scanId`. The pane, presence and agent tools in the originating workspace refer to the same snapshot and the same segment ids (a segment's id is its path). After scanning, call `rcarmo__daisy__storage__segments({ machine, scanId })` to list segments with sizes and shares — filter with `parentPath` for direct children or `query` for a path/name substring, sort by `size`, `name`, `path` or `delta`, and paginate with `offset`/`limit` (at most 200 per page). Call `rcarmo__daisy__storage__segment({ machine, scanId, segmentId })` to ask about one segment: its size and shares, parent, direct children and largest descendants. Reading a snapshot requires Work on its machine. Omit `scanId` to read the latest retained snapshot for the machine in this workspace; a `null` result means no snapshot (or segment) is retained — scan first. When a person asks about a segment they selected in the pane, their message carries the machine, `scanId` and segment path: inspect that exact snapshot rather than rescanning.

## Report the result honestly

Report `totalLabel`, `method`, `scannedAt` and the `scanId` with the largest entries. `changedCount` and `totalDeltaBytes` compare against the previous snapshot of the same workspace, machine, folder and options; per-segment `deltaBytes` says what grew or shrank. `method: "du"` means allocated disk usage from compatible GNU `du`; `method: "walk"` means apparent file sizes from a bounded walk. Windows, incompatible `du` and roots containing Pi-managed data need a walk. A walk excludes those managed folders and refuses `oneFileSystem: true` rather than crossing a device silently. Pass on `warnings`, `truncated` and `skipped`: a partial scan understates the total. Capacity and free space are present only when `df` answered. Sizes below the scan depth fold into `(other)` segments, which the summary omits from `largest`.

## Pane and UI-only steps

`rcarmo__daisy__pane__open({})` shows the sunburst pane to everyone viewing the session; `rcarmo__daisy__pane__close({})` requests closure and returns `requested: true` without promising a tab closed. Close requests leave a pane with uncommitted scan options or a pending shared edit open. Choosing a machine and folder in the pane, following or presenting the shared view, reviewing a **Send to Agent** summary, opening the current folder in native Files, and changing Daisy preferences are person-only steps in the UI. The segment listing is an agent tool, not a second file browser in the pane. Draft scan options do not affect live updates or presence until the person applies them. Sending a reviewed result rechecks the exact snapshot, even after a live refresh. A person needs **Use** access to view storage data, scan or change the shared view. **Read** can see machine status, not storage paths, sizes or snapshots. Live updates are off by default. An opted-in visible pane can watch eligible roots on This device or poll the machine; agents cannot start or stop that schedule.
