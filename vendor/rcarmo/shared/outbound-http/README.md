# Outbound HTTP

Proxmox and Portainer use these server-only helpers to pin draft probes to one checked set of addresses and to bound sequential raw API batches.

## Pin a draft probe

Pass a normalised URL to `prepareDraftPin` from `draft.server.ts` once per draft probe. It checks the host and all resolved addresses against the public address policy. The policy does not verify Internet routing. Pass the resulting pin and the same scope signal to each `sendNodeHttp` call from `transport.server.ts`:

```ts
const scope = outboundLifetime(signal, { ms: 30_000, message: "Draft probe deadline exceeded." });
try {
    const draftPin = await prepareDraftPin(withoutCredentials, policyRefusal, scope.signal);
    // Use this same pin and signal for all reads in the probe.
    return await readProbe({ draftPin, signal: scope.signal, check: scope.check });
} finally {
    scope.close();
}
```

`outboundLifetime` and `untilAborted` are in `lifetime.server.ts`. Closing the scope cancels outstanding requests and prevents late results from being used. The operating system's resolver can still finish after cancellation. A pinned request keeps the configured URL for the HTTP Host header and TLS peer name, uses a fresh direct connection, and never follows a redirect. Keep saved connection policy separate; these consumers allow saved LAN destinations under their own permissions.

## Bound a batch

Prepare and validate every request before calling `runOutboundBatch` from `batch.server.ts`. The consumer owns admission, URL and payload validation, authentication, and response projection. In `dispatch`, prepare the request before acquiring authority. For a saved Thing, check authority and start transport in the same queue turn. Check the deadline and signal and call `onDispatch` immediately before transport. Return the projected response. The runner counts an item as attempted once it is sent, retries only typed transient GET failures, and stops on deadline. Cancellation rejects the batch. An already dispatched write cannot be undone. The aggregate cap measures serialized success bodies retained in the result. A response that would exceed it is discarded and the batch stops. The cap does not limit total network traffic or peak memory.

Run `node --test shared/outbound-http/outbound.test.ts plugins/{proxmox,portainer}/test/outbound.test.ts` with the workspace dependencies installed. The fixtures use resolver and HTTP stand-ins and do not open sockets.
