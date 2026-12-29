# Daisy

Open **Daisy** in a session to see what is using storage on This device or any other machine Pi Roam can connect to — SSH hosts, Radius machines, Hydra machines, and any future machine kind. Pick a machine and a folder, scan, and read the result as an interactive sunburst: each ring is one directory level, and each segment's angle is its share of its parent.

[![Daisy showing a fictional home-folder scan as a sunburst, with an Open in Files action.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/daisy-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/daisy-pane.png)

## Scan a machine

Choose **+ → Daisy** in a session or run **Open Daisy pane** from `Cmd+K` / `Ctrl+K`. Select a machine and use the toolbar’s **Scan** or **Rescan** action. To change the target, open **Scan setup** and enter `~` for the machine account’s home or an absolute path. **Home** and **Root** apply those folder presets. Other edits stay local until you choose **Scan folder**, use the toolbar scan action, or press Enter in a text field. Depth, exclusions and the one-filesystem switch are under **Advanced scan options**.

Click a sunburst segment or focus it and press Enter or Space to zoom in. Click or activate the centre to go up one level, use a breadcrumb to jump to an ancestor, or press Escape in the chart. Hover or focus a segment for its path and size. Scan details and actions sit beside the chart on wider panes and below it on narrow panes. **Open in Files** opens the current folder on the scanned machine, or the containing folder when you zoom to a file or a grouped remainder. Browse the file tree there.

Scanning and reading retained paths, sizes and snapshots need **Use** access to the machine in that workspace. With **Read** access you can open the pane and see machine status, but not scan or see storage data. A machine last seen unavailable can still be scanned; Daisy tries to connect again and says so plainly when it cannot. One scan runs per machine at a time. Requests for the same folder and options join only within one workspace. **Cancel scan** requests cancellation of a scan you started. If you joined someone else’s scan, Daisy tells you it could not cancel it.

## Live updates and multiplayer

**Live updates** is off by default. When enabled in **Your preferences → Daisy**, This device can watch folders for changes; remote machines poll at the configured interval (30 seconds by default), with backoff when a machine is unreachable. A folder containing Pi-managed data can poll but is never watched recursively. One watcher or poller per workspace, machine, folder and options serves its visible panes. Work stops when their leases leave or expire.

Daisy shows the other viewers in the details area and outlines their selected segments. In **Scan setup**, **Follow shared view** mirrors the machine, folder, zoom and selection being presented; turn it off to explore independently. Changing the shared view needs **Use** access on its machine, and people without **Use** never see its paths or sizes. A retained snapshot can be shown only in the workspace that scanned it and for the matching folder and options. A peer’s update does not replace uncommitted edits. If your shared update is refused, try again or turn off **Follow shared view** to work locally.

## How sizes are measured

When GNU `du` can return NUL-delimited paths, Daisy measures allocated disk usage on the machine. `df` supplies capacity and free space when available. `du` reports directories, so a folder's own files appear as its `(other)` segment. On Windows, with non-compatible `du` (including BSD variants), or for roots that contain Pi-managed data, a bounded walk measures apparent file sizes and excludes the managed data. **Stay on one filesystem** is only available to `du` scans; turn it off if Daisy needs to walk. Daisy resolves the requested root and refuses Pi-managed folders, including aliases to them. It does not traverse child symbolic links.

By default Daisy skips build and cache folders — `node_modules`, `.git`, `.svn`, `dist`, `__pycache__` and similar, the default ignore list from the original [daisy](https://github.com/rcarmo/daisy) — and Pi Roam's own hidden data folders. Add your own names or patterns (`*.iso`, `backups`) in **Scan setup → Advanced scan options**, or turn the defaults off. The live-update toggle and remote rescan interval are in **Your preferences → Daisy**.

Scans are bounded: depth at most 12, at most 20,000 retained entries (small folders fold into `(other)`), capped output and a ten-minute wait limit for a scan. Cancellation of commands and directory reads depends on the machine connection. The scan details warn when the measured total may be incomplete or when the scan limits omit some entries.

## Ask the agent

In Code Mode, `rcarmo__daisy__storage__targets` lists the machines Daisy can scan in the session's workspace, and `rcarmo__daisy__storage__scan` returns a snapshot summary: `scanId`, total, method, capacity, warnings, change counts and the largest segments. `rcarmo__daisy__storage__segments` lists segments of a snapshot (filter by parent or search text, sort, paginate) and `rcarmo__daisy__storage__segment` describes one segment by id — its path — with children and largest descendants. Segment ids, paths and sizes are exactly what the pane shows for that `scanId`. The agent needs **Work** access on the machine, and the tools are read-only. `rcarmo__daisy__pane__open` and `rcarmo__daisy__pane__close` control the pane. In the pane, **Send to Agent** shares a reviewed summary, and **Ask Agent about segment** sends the selected segment with its snapshot id so the agent inspects the same data. A live refresh leaves the reviewed text and note intact. If that exact snapshot is no longer available or you lose access, Daisy refuses to send it.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.daisy
```
