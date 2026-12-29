# Restic repositories

List snapshots, run manual file backups and check encrypted Restic repositories. The plugin does not configure Pi Roam’s built-in Backup service.

## Find a repository

Inspect `api("rcarmo__restic__repository")` in Code Mode. Find repository Things with `pi__things__workspace__things({ kind: "rcarmo__restic__repository" })` and pass a row's ID as `repository`. Open one for the person with `pi__things__workspace__open({ thing })`.

## What agents can do

- `rcarmo__restic__repository__snapshots({ repository })` lists snapshots by running restic on the repository's target machine.
- `rcarmo__restic__repository__backup({ repository })` backs up the configured paths with the saved exclude patterns and tags, then returns the structured run result.
- `rcarmo__restic__repository__check({ repository })` verifies repository integrity.

These need the Run backups tick on the repository and Work on its target machine. One run at a time per repository; a concurrent run is refused. Runs require Restic 0.17 or later on a POSIX target; the plugin does not install the binary. Results are structured and appear in run history. The agent does not receive raw command output or credentials.

## What only a person can do

Creating or editing a repository, saving exclusions or tags, staging or replacing credentials, initialising, pruning and restoring are people-only editor actions. File browsing and two-snapshot comparison are also UI-only; they require Inspect snapshots and machine Use, not the right to make changes. No agent tool returns snapshot file listings or comparisons. Never ask a person to paste a repository password or cloud credential into chat; direct them to the repository's Settings instead. If a run reports no sealed credential or an unreachable machine, say so and let the person fix it in Settings.

The repository Thing’s **Snapshots** view shows cached metadata with **Details** on each snapshot and displays progress while a run is active. People use the Thing’s native **Settings** to review pruning, initialise the repository or change credentials. Whole-snapshot restore starts at the snapshot row. To restore selected paths, open **Browse files**, select entries in a folder and review the exact paths before confirming. A selected folder includes its contents. Pruning is repository-wide: the UI dry-runs retention and shows the exact snapshot IDs. The five-minute review applies only to its requesting person and configuration. Restore only to a new folder under an existing, canonical parent. If the repository configuration changes or a review expires, ask the person to review again rather than attempting an alternative command.

In **Settings** in the Thing’s home workspace, a person with **Edit** and machine **Use** can enable a backup schedule. A scheduled backup rechecks that person’s current access in the original workspace and does not replay a missed firing. Agents cannot create or dispatch schedules, read schedule authorizer IDs, or approve recurring prune. Direct the person to the Settings status for missed runs or reauthorization.
