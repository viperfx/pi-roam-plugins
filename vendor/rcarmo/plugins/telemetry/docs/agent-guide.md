# Check metric delivery

When remote usage charts lag or batches accumulate, check the Telemetry exporter before interpreting missing data. Compare local and remote figures in Usage.

## Read the queue

Inspect `api("rcarmo__telemetry")` in Code Mode and call `rcarmo__telemetry__status({})`. Check `config.enabled` and `config.intervalMinutes`, then compare `pendingSeries`, `queuedBatches`, `queuedBytes` and `droppedBatches` across readings. Report `lastSuccess` and summarise `lastError` without exposing host details.

A successful TCP write does not prove ingestion. Verify the period in **Usage → All instances**. Export skips earlier usage; remote queries can work with export off.

## Escalate to the owner

The tool is read-only. `rcarmo__telemetry__pane__open` opens the owner-only Hardware meters pane and `rcarmo__telemetry__pane__close` requests closing matching tabs in the current session. A close acknowledgement does not confirm that a tab closed. Hardware sampling runs only while an owner has the pane visible in a foreground browser tab. Agents cannot read hardware samples. A Pi owner can test the destination under **Your preferences → Telemetry**. Hardware readings are pane-only and never exported. Carbon TCP and HTTP queries use unauthenticated clear text. Confirm a trusted destination and who may see the results before enabling export.

Before changing destinations, ask the owner to resolve the queue. **Flush now** sends it to the saved host. **Discard pending exports** permanently drops unsent metrics after confirmation and leaves the local ledger intact.
