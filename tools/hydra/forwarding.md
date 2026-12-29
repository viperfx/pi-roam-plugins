# Native port forwarding for Hydra

Hydra does not register a port-forward carrier. Pi Roam 1.10.0 and 1.11.0 expose the management API, but do not supply a third-party carrier with an owner-authenticated, isolated browser origin or a live grant for the place that opened a forward. Hydra's remote link also lacks a loopback TCP stream operation.

## What the public API supplies

- `@earendil-works/pi-roam/v1/server/ports` exports `ForwardCarriers`. `pi.ports` selects a carrier by the machine kind from the things layer. Registering `MachineHosts` alone leaves Hydra unsupported. A carrier owns `follow`, `read`, `open`, `setPublic` and `close` and supplies the URLs. Ports Settings and the agent tools can stay unchanged.
- `PortsKind` checks the machine's Use for a person and Work for an agent in the workspace holding Ports. A person also needs Manage on Ports and must be an owner. An agent needs Use on Ports; the built-in tools also check the current conversation's machine, the Ports thing in effect and the tool switch. `ForwardsOn` follows the carrier while its reader has Read and sees the machine. Its detach ends the subscription, not the forward.
- `ForwardCarrier.open(machine, request, context)` receives a `ForwardOpen` with the port, optional name or public flag, and opener. The person or agent identity describes who opened it. Neither the request nor its invocation-scoped `Context` carries the checked workspace, the Ports thing or a subscribable grant. The same agent and conversation opening the same machine and port through two workspaces reach the carrier with identical request data. The carrier cannot use that data to expire a forward when its originating grant is revoked.
- The Chord `Http` registry, re-exported by `/v1/server`, supports routes and WebSockets with normal Pi authentication. It does not allocate or reserve a separate browser origin for an upstream service. `Http.hosts` adds allowed hosts to the shared router. `PublicAddresses` names addresses of this Pi; it does not allocate forward addresses. Proxying active remote content on Pi's app origin would give it the browser privileges of that origin. A raw loopback listener or a bearer URL stored in `Forward.url` does not enforce owner sign-in; readers and agents can receive that same URL.
- The built-in Radius carriers have separate ingress. This device uses a Radius relay origin and the host link; Radius machines use the `pi-env agent` forward operations and agent origins. Hydra runs `pi-env serve`, which does not advertise `forwards` or implement `forwardSet` and `forwardRemove`.

## HTTP requests and tunnels

An admitted server caller can already use `MachineHost.fetch` (Hydra's `connectionFetch`) for a request such as `host.fetch("http://127.0.0.1:5173/health", { redirect: "error", signal })`. The HTTP request leaves from the remote machine. This is enough for backend health checks and could carry a bounded HTTP-only preview once a separate authenticated origin and grant exist. It does not publish an address or authenticate browser navigations. The pi-env HTTP mode reads the request body whole and has no transparent WebSocket upgrade or general TCP stream. Dev servers that need hot reload over WebSockets, or streams that need full-duplex bytes, need a scoped tunnel or an equivalent dedicated transport.

## Upstream contracts to request

1. Let Ports hand a carrier a server-issued grant for the exact opening call: machine, workspace, caller and Ports thing, with a lifetime independent of the call. The grant should end on loss of machine Use or Work, loss of the authority that opened the forward (including owner or Ports permissions and applicable policy), hide or deletion. The host can keep the live check or expose an equivalent lease. Keep the existing `Forward` and `Opened` wire shapes. A plain workspace parameter alone would still require each carrier to duplicate the Ports checks and maintain their revocation rules.
2. Provide an owner-only private-origin handle, from Pi Roam or an explicitly configured ingress integrated with its sign-in. Allocate an isolated origin outside the Pi app's origin and cookie scope. Serve only the mapped forward there; check the current owner and their machine Use in the admitted workspace on every request and upgrade. Strip Pi credentials and internal routing headers in both directions. The handle must enforce origin checks, local bind and exposure policy, bound live connections, and close HTTP bodies and upgraded sockets when authority ends. Publish the URL as non-secret metadata. No public origins, wildcard bind or automatic relay fallback for Hydra's first version.

Keep one forward per machine and port, as Ports expects. Reopening may rename a forward but must keep its opener and grant; another workspace must not silently replace that grant. Refuse `public: true`, including through `setPublic`, without creating a route. Plugin unload, lease expiry, machine deletion, pairing revocation and link replacement must withdraw the route and close active streams. Reconnection must not replay bytes or recreate a forward from stale authority.

## Hydra link responsibilities

- Add a versioned, explicitly negotiated stream operation to the existing authenticated link. Leave the environment channel with `pi-env serve`. Give the trusted parent service a separate local entry for the forward operation; never accept it via a worker broker's arbitrary environment bytes. Old peers must be refused as unsupported, with no fallback to shell, `nc`, SSH or Radius.
- Set the remote destination to numeric loopback (`127.0.0.1`, and `::1` only if deliberately supported) and a validated port. Never take a host, resolved name, shell command or Unix path from a request. Apply any operator port restrictions in the parent and remote side. Open the TCP socket in the link service; do not spawn a helper process.
- Bound handshake time, idle time, concurrent streams and buffered bytes. Wait for the remote connect result before committing a proxied stream. Use backpressure and close both directions on revoke, delete, disconnect, replacement or cancellation. Bind streams to the current authenticated pairing and link generation; a new peer or connection must not inherit descriptors from an old one.

## Reproduce the API gap

The probe first opens port 5173 through the seeded Ports thing with the real Hydra machine connector: `kind carries no forwards`. It then adds a test carrier and calls `forwardPort({ machine, conversation, port: 5173 })` as the same worker through two holds, one at the root and one at a child workspace. Both calls reach the carrier with the same `machine` and `{ port: 5173, opened: { kind: "agent", session, conversation } }`. Withdrawing Work at the child refuses its next call before the carrier. The carrier never receives the checked workspace as part of the opening request.

Run both cases from the repository root with dependencies installed:

```sh
node --import @earendil-works/pi-roam/v1/testing/register --test plugins/hydra/test/forward-contract.test.ts
```

The isolated kind host also checks the owner gate and loss of Ports Use. It does not start a listener, enrol a machine or exercise a browser origin, active-stream teardown or the proposed link operation. Before enabling the carrier, test each of those boundaries on disposable loopback fixtures, including an anonymous request, a signed-in non-owner, a wrong origin, revocation during an HTTP body and WebSocket session, and a reconnect with an old link ID.
