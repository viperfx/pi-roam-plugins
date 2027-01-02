# Session Plan contract

Goals reads the released `SessionPlan` contract. Plan serves the version 1 contract alongside its guarded version 2 interface. A consumer can import the declaration without enabling Plan, but the service requires Plan to be running.

## Adopt the contract

Import from [`plan-contract.ts`](../plan-contract.ts). Bind the read to the session and use `readPlan` under Read admission. Mutations require Send admission. Use the [Plan version 2 interface](../../plugins/plan/contract.ts) for guarded proposal writes that compare the source text and revision together.

## Test the integration

Run the Plan server tests for version 1 compatibility and the Goals worker tests for session-scoped reads.
