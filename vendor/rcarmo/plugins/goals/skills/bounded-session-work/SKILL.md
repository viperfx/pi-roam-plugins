---
name: bounded-session-work
description: Choose Plan, Goals or Scheduler for checklists, bounded continuation across turns, or work that must start at a specified time. Use when a person asks for work to continue unattended or on a schedule.
---

# Run bounded session work

Choose one trigger for the work. Discover the available Code Mode tools and read their agent guides before writing. Enabling a plugin does not grant permission to start more work.

- **Track now:** Use Plan for a checklist. Read the current revision, keep other people's work, and patch only the intended steps. A checklist alone does not start another turn.
- **Continue until done:** Use Goals when the person authorises follow-up turns. Read the existing goal and Plan. Agree on observable completion and finite limits. If approval is pending, save a new goal with `activate: false`; do not replace someone else's goal without confirmation. Use Plan for milestones only if it belongs to this work. Completing every step of a linked Plan can finish the goal.
- **Start later:** Use Scheduler when the time matters. Confirm the target conversation, prompt, time zone and frequency. Check `task__list` for an existing task. Create a bounded prompt task; `dispatched` means queued, not completed. Check the target conversation before retrying. Do not create a recurring schedule to keep an active goal alive.

Record only verified progress. Reread shared state on conflict. A checkpoint cannot reset limits or clear stalls by itself. If blocked, say what is needed and stop automatic follow-ups. Pause or stop prevents future follow-ups without cancelling a turn already queued or running. Keep model selection unchanged unless the person approves it.
