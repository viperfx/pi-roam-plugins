# Saved connection guard

Use `createSavedConnectionGate` in a server facet that reads or edits credentials for a saved Thing. Proxmox and Portainer use it to share a queue across callers of the same Thing.

- Give the gate a record comparison that checks connection settings and a unique revision. Do not compare health or other observed data as connection settings.
- Use `edit` for record and vault updates. Call `invalidate` after committing a connection or safety change to abort outstanding operations for that Thing.
- Use `run` to capture a snapshot and get a guard. Pass `guard.dispatch` and `guard.signal` to the client. The dispatch callback checks its deadline and signal and starts transport synchronously. An optional bounded `beforeStart` check runs after the saved record check inside the same queue turn. Use it for live permission or confirmation checks that could change while a request waits, not for network transport. The queue releases as soon as transport starts; edits can proceed while the remote request is pending. The guard checks the current record again before publishing a reply.
- Publish health with a record update that calls `guard.assertRecordCurrent` inside the transaction. Recheck before writing a cache entry. Validate cache hits against the current record under `edit`.

An abort cannot undo a request the remote API has already received. Clients still need to honour cancellation and bound their requests.

The shared queue and guard tests are in [`plugins/proxmox/test/saved-connection-guard.test.ts`](../../plugins/proxmox/test/saved-connection-guard.test.ts).

[Retire saved credentials](credential-cleanup.md) describes how Proxmox and Portainer remove replaced or cleared credentials from the vault.

## Show and test a saved connection

Portainer and Proxmox use `preferences.web.tsx` in their native **Your preferences** sections. Pass the section’s `piece` and `onPiece`, the Pi workspace ID, and the Thing kind to `ConnectionSelector`. The selector lists This Pi and the active workspace, including visible inherited connections. `ConnectionPreferencesAction` links Thing Settings to a specific selection. The route contains IDs only. The selector checks live placement and requires **Edit** at the Thing’s actual home. It leaves a missing selection empty.

Admit the selected Thing at its home before showing `SavedConnectionControls`. Pass its saved URL, opaque revision, and credential availability together. The presenter shows the certificate checkbox only for HTTPS and never probes on mount. The plugin supplies the methods and formats its own probe result. A new target or revision discards the old result.

The contract in `preferences.ts` carries the selection scope and opaque revision on each action. `preferences.server.ts` rechecks visibility in that scope and **Edit** at the exact home. The plugin compares the revision in its own queue. Expose opaque revision IDs only, never legacy digests, credential identifiers or secrets. For legacy records, `null` lasts until a connection edit assigns a new revision.

The Portainer and Proxmox page tests cover the native Settings link, HTTPS and HTTP controls, and credential staging. Their server tests exercise explicit saved HTTP probes, stale revisions and exception reset on URL changes.
