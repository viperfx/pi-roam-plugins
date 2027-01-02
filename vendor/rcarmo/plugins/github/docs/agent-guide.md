# Show GitHub Tracker

When a Pi owner asks to see recent issues or pull requests, open the cached tracker in the session. The agent can arrange the pane but cannot read its rows or change GitHub through it.

## Show recent activity

Inspect `api("rcarmo__github")` in Code Mode. Call `rcarmo__github__pane__open({})`. Only Pi owners can see tracker data. Opening the pane does not refresh GitHub. It shows open work updated in the owner’s selected activity window (24 hours by default). While a longer window is loading or unavailable, the pane shows up to 24 hours of cached activity. Missing rows do not establish that the backlog is empty.

Owners share the server’s GitHub CLI account, tracked repositories and schedule. Ask the owner to check **Your preferences → GitHub Tracker** to change **Show activity from** or troubleshoot stale data. Only the person can change their activity window; it does not change polling. Removing a repository deletes its cached history for everyone.

## Discuss one item

Ask an owner with Send permission to choose **Send to Agent** on a visible row and review the URL and optional note. The item must match the latest tracker data and have an update in the last 24 hours, even in a longer view. Sharing requires a successful public visibility check performed since the server started and less than an hour ago. Respect a missing action. A shared URL grants no authority to edit the issue or merge a pull request.

On request, `rcarmo__github__pane__close({})` asks current session viewers to close Tracker tabs. It leaves the schedule running.
