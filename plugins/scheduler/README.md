# Scheduler

Have routine work happen at a set time without asking each time, such as a summary of yesterday’s changes every weekday morning. A task sends a prompt to the agent or runs a shell script, once or on a recurring schedule.

[![Scheduler lists a weekday digest, a daily link check and a one-off release task, with Run now controls and recent results.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/scheduler-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/scheduler-pane.png)

## Schedule a task

The pane and global defaults require Pi owner access. Open **+ → Scheduler** in the target conversation, choose **New task** and enter a name.

1. Choose **Agent prompt** or **Shell script** and enter the prompt or command. Switching modes requires a fresh prompt or command.
2. For **Cron**, enter five fields (`min hour dom month dow`), for example `0 9 * * 1-5` for 09:00 on weekdays. Month and weekday fields accept three-letter names such as `JAN` and `MON-FRI`. You can also use `@hourly`, `@daily`, `@weekly` or `@monthly`. For **One-shot**, enter an ISO timestamp with an offset or `Z` in **Run at (ISO)**.
3. Check **IANA timezone** for cron and quiet hours. Set both **Quiet start** and **Quiet end** to skip runs from the start up to, but not including, the end. Equal start and end times mean no quiet hours. A one-off run skipped during quiet hours does not run later.
4. Select **Schedule**. Switch between **This session** and **All sessions** to check the next run and recent results.

For example, keep **Agent prompt**, enter “Summarise yesterday’s commits”, set **Cron** to `0 9 * * 1-5` and **IANA timezone** to your zone. Choose **Schedule**, then choose **Run now** on the new task to try it at once. **Recent runs** shows `dispatched` when the prompt reaches the conversation, where the agent’s answer appears.

New tasks default to **Agent prompt** and the server’s time zone. Scripts time out after 120 seconds by default. Change these settings, the default model and agent instructions in **Your preferences → Scheduler**.

### How cron matches

Within a selected month, a restricted day-of-month or day-of-week field can match independently when both fields are restricted. Only a bare `*` is a wildcard for that rule. Scheduler checks epoch-minute boundaries in the chosen time zone: a repeated clock minute matches only on its first occurrence, and a skipped clock minute does not match.

Scheduler searches up to eight years ahead, including for Feb 29 across a non-leap century. It rejects impossible schedules, such as Apr 31 with no matching weekday rule, and schedules whose quiet hours cover every matching time. Not finding a match within eight years is a separate error.

## Choose what runs

**Agent prompt** (`executionKind: "agent"`, `prompt`) sends a plugin message. Task instructions or the default instructions appear as text in that message. If the conversation is busy, the prompt joins the queue.

A task’s `modelOverride` takes precedence over the Scheduler default. If either supplies a model, Scheduler changes the conversation’s saved model and thinking level before submitting the prompt. This affects later turns. Pi Roam does not pin the model to the queued prompt. With neither setting, the conversation keeps its model.

**Shell script** (`executionKind: "script"`, `command`) runs in the target conversation’s execution environment. It uses the conversation’s current folder unless you set **Working directory** (`cwd`). A missing worker, location or environment fails the run. Scheduler never retries the command on another host.

Scheduler disables scripts saved by version 0.2.0 on upgrade. That version did not distinguish `command` from `prompt` in storage. Review and save the command in the pane before enabling or running the task.

## Pause, run or remove a task

**Pause** prevents future scheduled runs until you select **Resume**. **Remove** deletes the schedule. Neither cancels work already under way. **Run now** works even on a paused task, bypasses quiet hours and mute settings, and leaves the schedule unchanged. Scheduler skips archived sessions even for manual runs.

The server refuses a stale edit if another viewer or an execution changes the task while your form is open. Your draft stays visible. An agent’s close request leaves an open task form alone.

Check **Recent runs** before retrying. For prompts, `dispatched` means the worker submitted the message. Check the conversation for the agent’s result. For scripts, the log includes the exit code when available and up to 1,000 characters of output. An interrupted call can appear as `failed` even if the worker accepted it.

Use **Select** on one task or recent run, then **Send to Agent** to preview its metadata for the pane’s conversation. The preview omits prompts, scripts, overrides, working directories, run output and error text. The **All sessions** view still lists tasks from other sessions, but those tasks and runs cannot be sent from this pane.

The server claims due tasks in a SQLite transaction, advances recurring schedules and disables one-off tasks before calling the worker. Editing a task’s name or other non-scheduling fields does not move its next run. Up to four scheduled tasks can run at once. Registered jobs do not wait for those tasks or overlap their own previous runs. After dispatching due work, Scheduler checks a few older cron schedules with no next run at a time. It disables schedules it can prove will never match. If it cannot calculate a next run for another reason, it keeps the task enabled, reports the reason in server diagnostics and retries later.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Pane["Scheduler pane"] --> Store["`**SQLite WAL**
Schedules and leases`"]
  Store --> Check["Check time and session"]
  Check --> Worker["Session worker"]
  Worker --> Prompt["Submit prompt"]
  Worker --> Script["Run command"]
```

## Schedule from Code Mode

The `rcarmo__scheduler` tools let agents manage and run prompt tasks in their own session, read defaults, and open or close the pane. They can inspect that session’s tasks and history, including script commands and output, but cannot change or run script tasks.

Use `rcarmo__scheduler__task__make` with `kind: "cron"` and `cron`, or `kind: "once"` and `runAt`. To skip overnight runs, set `quietHours: { start: "23:00", end: "07:00" }`.

## Recurring jobs from plugins

Plugins can register recurring server jobs through `SchedulerJobs` (`./contract.server`). Use a stable job ID. Scheduler saves the next firing in SQLite and keeps it across restarts if the contributing plugin, cron expression and time zone still match. When a job loads after its next firing is due, Scheduler skips missed times and calculates the next future firing. A change to the cron expression or time zone starts a new schedule.

Scheduler records the next firing before calling the job. It skips firings while that job is still running and does not retry failed or interrupted invocations. A crash can lose a firing even if the job never started. A crashed runner’s lease can also delay the next run until it expires. Jobs must await their work. If an external service can finish an operation after Pi Roam stops, use an application-level idempotency key before repeating that operation.

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.scheduler
```
