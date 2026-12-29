# Report token use and estimated cost

When someone asks what a session or Pi installation used, read its local ledger for 7 or 30 days. Use Subscriptions for remaining provider allowances.

## Match the question to the scope

Inspect `api("rcarmo__usage")` in Code Mode. Call `rcarmo__usage__ledger__read({ windowDays: 7, sessionOnly: true })` for this session. Omit `sessionOnly` for local totals across sessions. You cannot request another session’s details.

Report the scope, UTC date range and `totals`. Use `series` to compare providers and models. Check `days` for unobserved dates and partial days before comparing periods. Report cost as an estimate in US dollars. A null `hitRatePercent` means the rate is unavailable.

## Investigate a possible cache miss

Inspect `cacheRebills` in the session report. These flags compare consecutive requests to the same provider and model. The extra cost assumes a 90% cache discount. Only the provider can confirm charges. Avoid exposing individual conversation or entry IDs.

`rcarmo__usage__pane__open({})` shows aggregate charts. With Telemetry configured, signed-in readers can select **All instances** there. Only owners can see cross-session re-bill events. `rcarmo__usage__pane__close({})` requests closure without changing the ledger.
