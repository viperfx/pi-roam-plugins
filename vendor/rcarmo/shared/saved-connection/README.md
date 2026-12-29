# Saved connection guard

Use `createSavedConnectionGate` in a server facet that reads or edits credentials for a saved Thing. Proxmox and Portainer use it to share a queue across callers of the same Thing.

- Give the gate a record comparison that checks connection settings and a unique revision. Do not compare health or other observed data as connection settings.
- Use `edit` for record and vault updates. Call `invalidate` after committing a connection or safety change to abort outstanding operations for that Thing.
- Use `run` to capture a snapshot and get a guard. Pass `guard.dispatch` and `guard.signal` to the client. The dispatch callback checks its deadline and signal and starts transport synchronously. The queue releases as soon as transport starts; edits can proceed while the remote request is pending. The guard checks the current record again before publishing a reply.
- Publish health with a record update that calls `guard.assertRecordCurrent` inside the transaction. Recheck before writing a cache entry. Validate cache hits against the current record under `edit`.

An abort cannot undo a request the remote API has already received. Clients still need to honour cancellation and bound their requests.

The shared queue and guard tests are in [`plugins/proxmox/test/saved-connection-guard.test.ts`](../../plugins/proxmox/test/saved-connection-guard.test.ts).

[Retire saved credentials](credential-cleanup.md) describes how Proxmox and Portainer remove replaced or cleared credentials from the vault.
