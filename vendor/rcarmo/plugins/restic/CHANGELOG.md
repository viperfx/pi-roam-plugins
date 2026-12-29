## [0.3.0] - 2026-12-29

- Add opt-in scheduled backups to the repository Thing’s Settings. Choose a cron expression and time zone, see the next firing, and pause the schedule. Runs recheck access in the repository’s home workspace and do not replay missed firings. Run history identifies manual and scheduled runs; editors can see who authorized each scheduled attempt. Pruning remains manual and requires the exact snapshot review.

## [0.2.0] - 2026-12-29

- Browse snapshot folders and compare two snapshots with bounded, redacted results and a partial-result notice.
- Review exact selected paths before restoring to a new private folder. The short-lived review is single-use and bound to the person, repository settings and snapshot.
- Set exclude patterns and tags per repository. Existing repositories keep their settings and credentials and start with empty lists. An open 0.1.0 view can still read and edit the repository without changing the new options.

## [0.1.0] - 2026-12-28

- Add the Restic repository Thing (`rcarmo.restic.repository`): repository URI, target machine, backup paths, and retention policy, with the password and cloud credentials staged by a person and sealed in pi.secrets.
- Browse snapshots and run backups and integrity checks from the repository view or the `rcarmo__restic__repository__snapshots`, `backup`, and `check` agent tools; runs execute on the target machine with the password in a private temporary directory and are recorded in a structured run history.
- Add people-only, revision-checked settings and destructive actions: show the exact IDs in a repository-wide retention dry run, apply only the reviewed IDs, and restore only to a new directory.
- Show expandable cached snapshots and progress for normal runs. This plugin handles manual file backups separately from Pi Roam’s built-in Backup service.
