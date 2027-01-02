# Session usage contract

Usage serves `SessionUsageFeed`. Dream reports consolidation usage; Steward reports Auto classifier counters without exposing upstream model IDs. Telemetry is an indirect consumer through its type-only `UsageExporter` import; it does not call the session feed.

## Adopt the contract

Import from [`usage-contract.ts`](../usage-contract.ts). Import the shared declaration in a session worker or a server facet. Usage derives the caller’s scope from admission. Pass `sessionOnly: true` to `readLedger` for session totals; aggregate reads from a worker expose less detail than server reads. Do not assume that an absent measurement is zero or that another session’s report is readable.

## Test the integration

Run the Usage server tests for session and ledger scope, and the Dream and Steward suites for optional feed availability.
