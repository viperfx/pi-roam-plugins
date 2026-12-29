# Show GitHub Tracker

When a Pi owner asks to see recent issues or pull requests, open the cached tracker in the session. The agent can arrange the pane but cannot read its rows or change GitHub through it.

## Show recent activity

Inspect `api("rcarmo__github")` in Code Mode. Call `rcarmo__github__pane__open({})`. Only Pi owners can see tracker data. Opening the pane does not refresh GitHub. It shows open work updated in the past 24 hours; missing rows do not establish that the backlog is empty.

Owners share the server’s GitHub CLI account, tracked repositories and schedule. Ask the owner to check **Your preferences → GitHub Tracker** for stale data. Removing a repository deletes its cached history for everyone.

## Discuss one item

Ask an owner with Send permission to choose **Send to Agent** on a visible row and review the URL and optional note. Sharing requires a successful public visibility check performed since the server started and less than an hour ago. Respect a missing action. A shared URL grants no authority to edit the issue or merge a pull request.

On request, `rcarmo__github__pane__close({})` asks current session viewers to close Tracker tabs. It leaves the schedule running.
