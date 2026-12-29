# Cron and time zones

Calculate the next firing of a five-field cron expression in an IANA time zone. Scheduler and Restic use the same calendar rules but own their own authorization, storage, and dispatch.

## Use the evaluator

```ts
import { prepareCronSchedule } from "../../shared/cron/cron.ts";

const schedule = prepareCronSchedule("0 3 * * *", "Europe/Lisbon");
if ("impossible" in schedule) throw schedule.impossible;
const next = schedule.nextAfter(Date.now());
```

Validation rejects invalid expressions and time zones. `nextAfter` searches strictly after the input time and returns `null` when it finds nothing within the search horizon. It skips wall times absent at a daylight-saving transition and does not repeat the same wall minute on a fall-back transition. Scheduler may also pass a quiet-hours window.

The evaluator never starts a timer or persists anything. Consumers decide what counts as a missed firing, how to claim a firing once, and who may authorize its work. Test the calendar in `plugins/scheduler/test/cron.test.ts` and the Restic consumer in `plugins/restic/test/schedule.test.ts`.
