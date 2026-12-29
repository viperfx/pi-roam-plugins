# Changelog

## [0.3.2] - 2026-12-28

- The dashboard and session pane share matching inventory and container snapshot requests.

## [0.3.1] - 2026-12-28

- Keep Docker hosts and each environment’s resource sections collapsed or expanded, and pin hosts and containers above other matching cards.

## [0.3.0] - 2026-12-27

- Enrol a dedicated Linux container as a Pi Roam Machine for Files and agent execution. Requires verified Portainer HTTPS and a direct, mutually authenticated Docker connection over HTTP/1.1 only. The dashboard and existing endpoint permissions are unchanged.

## [0.2.10] - 2026-12-27

- Show Send to Agent on standalone resource dashboards. Choose a session and conversation before reviewing the snapshot. Session panes continue to use their own conversation.

## [0.2.9] - 2026-12-26

- Require destructive opt-in for container execution.
- Limit draft connection tests to public addresses. Keep saved LAN connections available to editors and stop local operations when their credential or guardrails change.
- Bound raw request batches by retained response size and total time.

## [0.2.8] - 2026-12-26

- Show environment variable names without their values in agent responses. Withhold authored stack files and omit the environment from diagnostic Compose previews, while retaining the original inputs for redeploys.

## [0.2.7] - 2026-12-26

- Add an agent guide for `rcarmo.portainer:agent-guide` in Pi Roam’s built-in Docs.

## [0.2.6] - 2026-12-26

- Show RAM in decimal MB or GB, and disk usage and cumulative I/O in matching binary units across the dashboard.

## [0.2.5] - 2026-12-26

- Show progress while loading connections or host details.

## [0.2.4] - 2026-12-26

- Send a reference to one Docker host, stack, container or disk usage category from its card. The header still shares host status and counts.

## [0.2.3] - 2026-12-26

- Share a preview of the selected Docker host’s status and known container counts from the session pane.

## [0.2.2] - 2026-12-26

- Hover over a relative time or focus it with the keyboard to see the exact local date and time. Elanor tooltips also label the section, paging and settings icons.

## [0.2.1] - 2026-12-25

- Use smaller text for resource cards, readings and status in the session pane. The full dashboard and controls keep their existing sizes.

## [0.2.0] - 2026-12-25

- Show Docker environments as host cards. Filter hosts, Compose stacks, containers and disk usage separately. Expand one running container for a timestamped Docker stats snapshot.
- Show a successful test with no visible environments separately from a failed test. Scope live inventory and storage to the selected host, and retain the prior inventory on a failed refresh.
- Refresh the visible dashboard in place. Preferences set the minutes per hour of scale or turn off automatic refresh.

## [0.1.4] - 2026-12-25

- Use shared tab matching for pane-close events. Requests still affect only this plugin’s closable tabs in the receiving area.

## [0.1.3] - 2026-12-25

- Use labelled endpoint and API key fields. Connection checks and secret rotation are unchanged.

## [0.1.2] - 2026-12-25

- Use Pi Roam’s search field for containers. Dashboard cards distinguish unavailable readings from zero counts and show connection status as text.

## [0.1.1] - 2026-12-25

- Share the endpoint and environment picker with Proxmox. Long environment names no longer push toolbar actions outside narrow panes.

## [0.1.0] - 2026-12-24

- Add workspace-inheritable Portainer endpoints with vault-backed API keys, a connection test, and separate **Use** and **Edit** permissions. New endpoints verify TLS certificates and are read-only by default.
- Add 42 server-side workflows for Docker environments, Compose stacks, containers (including standalone `container.upgrade` with rollback on failed start), images, networks, and volumes. Code Mode tools support progressive discovery and bounded raw API requests.
- Add a Portainer dashboard and session pane with environment switching, Compose stack listing, and container filters. Agents can open and close the pane. **Your preferences → Portainer** controls pane visibility and the default container filter.
