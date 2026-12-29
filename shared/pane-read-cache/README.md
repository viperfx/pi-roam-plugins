# Pane read cache

Share a read between pane instances that already hold the same admitted client. Pass that client reference as the weak scope key. The query key must include the resource, scope, window and revision where they apply. Never key a cache by a friendly label or a URL alone.

Use `PaneReadCache` from `cache.ts` in the web facet. Supply a bounded capacity and the result’s expiry. Call `read` when a pane needs the data, use the immediate `cached` result if present, and release the lease on a switch or unmount. An explicit refresh skips a saved result and joins a matching pending request. When every consumer releases pending work, the cache aborts it. It does not publish to the panes; each consumer still checks its current query when the result arrives.

Call `forget` on a known loss of access. Keep the existing server admission on every query. A cache entry does not grant access. Do not retain writes, drafts, or text not meant for every reader of the exact scope. Prefer a shared live hold for continuously maintained server state.

`consume` handles the lease for an `async` caller with its own cancellation signal. For work that always needs a fresh server permission or credential check after completion, use `pendingOnly`. Use a facet-local scope on the server only after the method admits the caller and every admitted caller sees the exact same result. PowerToys uses this for the common Pi host snapshot.

Usage, Timing, Dream status, Notify, Scheduler and the Subscriptions token chart for a session share short-lived browser results. Dream search, Proxmox and Portainer join pending browser reads. Proxmox and Portainer also retain credential-checked overviews on the server. `cache.test.ts` checks deduplication, eviction, isolation and cancellation.

```ts
const reports = new PaneReadCache<Report>(8);
// `client` is the current admitted reference; `window` and `revision` belong to this pane's view.
const report = await reports.consume(
  client,
  JSON.stringify([window, revision]),
  (requestSignal) => loadReport(client, window, requestSignal),
  { expiresAt: (finishedAt) => finishedAt + 10_000 },
  paneSignal,
);
```
