# Daisy

When disk space runs low, find the folders taking up room before deciding what to remove. It works on This device and on the SSH, Radius and Hydra machines Pi Roam connects to.

[![Daisy showing a fictional home-folder scan as a sunburst, with Files and folders below the chart.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/daisy-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/daisy-pane.png)

## Scan a machine

Choose **+ → Daisy** in a session or run **Open Daisy pane** from `Cmd+K` / `Ctrl+K`. Select a machine and use the toolbar’s **Scan** or **Rescan** action. Daisy scans your home folder unless you change it, and a scan reads sizes without changing any files. To change the target, open **Scan setup** and type in **Folder to scan**. The shared typeahead suggests folders on the selected machine. Tab completes a folder and lists its children; Enter or a click selects a suggestion without scanning. To enter a path directly, type `~` for home, `/` for the filesystem root on Unix, or an absolute path. Choose **Scan folder** or use the toolbar scan action to apply the draft. Depth, exclusions and the one-filesystem switch are under **Advanced scan options**.

The result is a sunburst: each ring is one directory level, and each segment's angle is its share of its parent. Click a segment or focus it and press Enter or Space to zoom in. Click or activate the centre to go up one level, use a breadcrumb to jump to an ancestor, or press Escape in the chart. Point at a segment to outline it and see its path and size. Keyboard focus also shows the reading. Scan details sit beside the chart on wider panes and below it on narrow panes.

Choose **Files and folders** below the chart to see the current folder’s retained entries, largest first. Filter by name or page through the results. The pager keeps keyboard focus at the first and last pages. This includes tiny files and entries measured at 0 B, even when they have no visible segment. Select a folder to go into it or a file or link to inspect its path and size. Reopen the list to select a sibling. The list uses the scan snapshot, not a live directory listing, and does not open file contents. GNU `du` lists at most one name for each hard-linked file, even if it is empty. Use **Open in Files** to check the live folder.

Use the icons beside **Rescan** to open the current folder. The folder icon (**Open in Files**) opens it on the scanned machine. For a file, link or grouped remainder, this is the containing folder. With Webterm on, the terminal icon (**Open in Ghostty**) appears both in the toolbar and beside the selectable path below the chart instructions. Either button starts a shell in the same folder if the machine supports kept terminals. It does not move the conversation or type a command.

Scanning and reading retained paths, sizes and snapshots need **Use** access to the machine in that workspace. With **Read** access you can open the pane and see machine status, but not scan or see storage data. A machine last seen unavailable can still be scanned; Daisy tries to connect again and says so plainly when it cannot. One scan runs per machine at a time. Requests for the same folder and options join only within one workspace. **Cancel scan** requests cancellation of a scan you started. If you joined someone else’s scan, Daisy tells you it could not cancel it.

## Live updates and multiplayer

**Live updates** is off by default. When enabled in **Your preferences → Daisy**, This device can watch folders for changes; remote machines poll at the configured interval (30 seconds by default), with backoff when a machine is unreachable. Daisy uses polling only for Pi-managed folders, their parents and their subfolders. This also applies to aliases and to scans with **Include Pi files** on. One watcher or poller per workspace, machine, folder and options serves its visible panes. Work stops when their leases leave or expire.

Daisy can outline a segment another viewer has selected. In **Scan setup**, **Follow shared view** mirrors the machine, folder, zoom and selection being presented; turn it off to explore independently. Changing the shared view needs **Use** access on its machine, and people without **Use** never see its paths or sizes. A retained snapshot can be shown only in the workspace that scanned it and for the matching folder and options. A peer’s update does not replace uncommitted edits. If your shared update is refused, try again or turn off **Follow shared view** to work locally.

## How sizes are measured

When GNU `du` can return NUL-delimited paths, Daisy measures allocated disk usage on the machine. `df` supplies capacity and free space when available. `du --all` reports individual files and links as well as directories. Daisy uses GNU `stat` to identify entries without following links. On Windows, with non-compatible `du` (including BSD variants), or for roots that contain Pi-managed data (unless **Include Pi files** is on), a bounded walk measures apparent file sizes and excludes the managed data; a POSIX walk still asks `df` for capacity. On Windows, capacity and free space for a drive-letter folder come from PowerShell's `Get-PSDrive` when it can answer — on a quota-limited drive that is the quota the account sees, not necessarily the volume size — and network (UNC) folders report no capacity. If PowerShell fails or times out, Daisy keeps the scan and warns that capacity is unavailable. **Stay on one filesystem** is only available to `du` scans; turn it off if Daisy needs to walk. Daisy resolves the requested root and refuses Pi-managed folders, including aliases to them, unless **Include Pi files** is on — then they scan like any other folder and `du` may measure them. It does not traverse child symbolic links.

Hard links, sparse files and clones are counted differently by the two methods, and the scan details say which method measured. `du` counts a hardlinked file once per scan and reports allocated blocks, so a sparse file shows the space it really occupies; APFS clones, btrfs reflinks and snapshots still report their allocated blocks, which can overstate what deleting them would free. The walk has no inode or block data to work with, so it counts every hard link at full apparent size and a sparse file at its full length, and does not distinguish clones, reflinks or snapshots. A walk total can therefore exceed the space actually allocated, and its warning says so rather than presenting apparent sizes as disk usage.

By default Daisy skips build and cache folders — `node_modules`, `.git`, `.svn`, `dist`, `__pycache__` and similar, the default ignore list from the original [daisy](https://github.com/rcarmo/daisy) — and Pi Roam's own hidden data folders. **Include Pi files** shows those managed folders in the scan. To scan one directly, enter its path. Folder suggestions still omit managed folders. Add your own names or patterns (`*.iso`, `backups`) in **Scan setup → Advanced scan options**, or turn the defaults off.

**Respect .gitignore files** applies Git patterns, including negation, directory-only patterns, anchoring and `**`. Because `du` cannot express those rules, this option always uses the walk: sizes are apparent, ignored entries are excluded from the total outright, and it cannot combine with **Stay on one filesystem**. Only `.gitignore` files at or below the scanned folder apply; rules from parent folders, the global excludes file and `.git/info/exclude` are not read. A tracked file that matches a rule is still skipped. On Windows, matching ignores ASCII case.

Daisy warns and skips a whole `.gitignore` file if it cannot read it, if it exceeds 128 KiB or if it would take the scan over 4,096 rules or 1 MiB of rule files. Earlier files still apply. If matching a single entry exceeds the work limit, Daisy stops the scan without publishing a total. The live-update toggle and remote rescan interval are in **Your preferences → Daisy**.

Scans report up to 12 levels and retain at most 20,000 entries. At the depth limit, scan the folder directly to see its children. Folder totals include measured space that is not listed separately. A chart segment labelled `(other)` can include directory overhead and omitted entries. It is not a file.

If the `du --all` output exceeds 8 MiB, or if GNU `stat` fails or takes more than 15 seconds, Daisy tries a directory-only `du` scan with the same exclusions and filesystem setting. If the first scan completed, Daisy keeps its totals and uses the retry only to identify folders. A failed or partial retry cannot replace those totals. Check **Scan details** for omissions and partial totals.

On POSIX, different names can decode to the same text. Daisy refuses a scan or folder lookup if the requested or resolved path contains the Unicode replacement character (U+FFFD). This includes aliases to such folders. Daisy omits child names with this character from suggestions and scans, even when intentional. Their space remains in `du` totals.

A walk skips these names and marks the total as partial when it sees them. The machine can also drop names that are not valid UTF-8 before Daisy sees them. Their sizes can be missing even when the skipped count is zero.

Scans have a ten-minute wait limit. Cancellation of commands and directory reads depends on the machine connection.

## Ask the agent

In Code Mode, `rcarmo__daisy__storage__targets` lists the machines Daisy can scan in the session's workspace, and `rcarmo__daisy__storage__scan` returns a snapshot summary: `scanId`, total, method, capacity, warnings, change counts and the largest segments. `rcarmo__daisy__storage__segments` lists segments of a snapshot (filter by parent or search text, sort, paginate) and `rcarmo__daisy__storage__segment` describes one segment by id — its path — with children and largest descendants. Segment ids, paths and sizes are exactly what the pane shows for that `scanId`. The agent needs **Work** access on the machine, and the tools are read-only. `rcarmo__daisy__pane__open` and `rcarmo__daisy__pane__close` control the pane. In the pane, **Send to Agent** beside **Scan details** shares a reviewed summary. The chat icon immediately before the path (**Send path to chat**) previews the displayed path, machine ID, scan ID and segment ID. Choose **Post to chat** to add the reference without starting a turn, or add an instruction and choose **Send** to ask the agent to act on it. A grouped remainder uses its real containing folder as the path and keeps its own segment ID. A live refresh leaves the reviewed text and note intact. If that exact snapshot is no longer available or you lose access, Daisy refuses to send it.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.daisy
```
