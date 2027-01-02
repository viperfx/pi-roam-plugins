# Steward contracts

Steward serves `StewardMasking` and `StewardAccountAccess` for server facets. Subscriptions reads the masking snapshot and verifies the account binding before showing the corresponding model information.

## Adopt the contract

Import from [`steward-contract.ts`](../steward-contract.ts). Hold the contract from a server facet, never from a browser or worker. A masking snapshot is not an access grant. Check scope Use separately and omit an upstream binding that cannot be verified.

## Test the integration

Run the Steward native server and Subscriptions resolver tests for grants, stale revisions and refused bindings.
