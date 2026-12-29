# Check metric delivery

When remote usage charts lag or batches accumulate, check the Telemetry exporter before interpreting missing data. Compare local and remote figures in Usage.

## Read the queue

Inspect `api("rcarmo__telemetry")` in Code Mode and call `rcarmo__telemetry__status({})`. Check `config.enabled` and `config.intervalMinutes`, then compare `pendingSeries`, `queuedBatches`, `queuedBytes` and `droppedBatches` across readings. Report `lastSuccess` and summarise `lastError` without exposing host details.

A successful TCP write does not prove ingestion. Verify the period in **Usage → All instances**. Export skips earlier usage; remote queries can work with export off.

## Escalate to the owner

The tool is read-only. There is no Telemetry pane. A Pi owner can test the destination under **Your preferences → Telemetry**. Carbon TCP and HTTP queries use unauthenticated clear text. Confirm a trusted destination and who may see the results before enabling export.

Before changing destinations, ask the owner to resolve the queue. **Flush now** sends it to the saved host. **Discard pending exports** permanently drops unsent metrics after confirmation and leaves the local ledger intact.
