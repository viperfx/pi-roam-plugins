# Schedule a prompt and check its run

When someone requests a reminder or recurring agent task, confirm the prompt, conversation, time zone and frequency. Agent tools can manage prompt tasks only in their own session.

## Check before scheduling

Inspect `api("rcarmo__scheduler")` in Code Mode. Use `rcarmo__scheduler__task__list({})` to avoid duplicates and `rcarmo__scheduler__settings__read({})` to check defaults. A scheduled model choice can change the conversation’s saved model for later turns.

Call `rcarmo__scheduler__task__make` with `name`, `conversation`, `executionKind: "agent"`, `prompt` and one schedule:

- `kind: "once"` with an ISO `runAt` including an offset or `Z`.
- `kind: "cron"` with five fields such as `cron: "0 9 * * 1-5"` and an IANA `timezone`. A repeated local minute fires only on its first occurrence.

Verify the returned task and next run. Quiet hours can skip a one-shot permanently. A Pi owner manages scripts in the pane. Even if you can see commands and output in history, keep them private.

## Avoid duplicate runs

Use `rcarmo__scheduler__task__runs({ taskId })` before retrying. `dispatched` confirms submission only. Check the conversation for completion. An interrupted submission can appear as failed after acceptance.

Confirm immediate execution before `rcarmo__scheduler__task__run({ id })`. Require explicit permission for `force: true`, which bypasses mute and quiet hours. Prefer `rcarmo__scheduler__task__pause({ id })` to permanent removal. Neither pausing nor removing cancels work in progress.
