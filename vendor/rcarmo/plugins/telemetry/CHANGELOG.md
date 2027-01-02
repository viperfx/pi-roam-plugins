# Changelog

## [0.4.0] - 2026-12-30

- Add the owner-only **Hardware** pane for This device: CPU, memory, disk capacity and available Linux pressure, primary-interface network rates, temperatures, GPU utilisation and NPU presence. Visible owner panes share one two-second poller. Sampling stops and clears its history when the last visible owner leaves.
- Add `rcarmo__telemetry__pane__open` and `rcarmo__telemetry__pane__close` for the Hardware pane. Hardware readings stay owner-only in the pane.

## [0.3.7] - 2026-12-26

- Add an agent guide for `rcarmo.telemetry:agent-guide` in Pi Roam’s built-in Docs.

## [0.3.6] - 2026-12-26

- Use the same loading indicator as Pi Roam’s chat and sidebar.

## [0.3.5] - 2026-12-26

- Show progress while loading telemetry settings.

## [0.3.4] - 2026-12-26

- Confirm before discarding pending exports. Keep unsaved settings intact and show any error in the confirmation so you can retry.

## [0.3.3] - 2026-12-25

- Use the configured query endpoint without following redirects. Stop reading VictoriaMetrics and Graphite responses above 16 MiB.

## [0.3.2] - 2026-12-25

- Use labelled shipping fields with native numeric validation. Remove styles left over from the old chart pane.

## [0.3.1] - 2026-12-24

- Added `rcarmo__telemetry__status` in Code Mode so session agents can introspect remote exporter configuration, pending Carbon series, queued batches, and delivery health.

## [0.3.0] - 2026-12-24

- Split local collection and the charting pane into `rcarmo.usage` (#5), making `rcarmo.usage` a required prerequisite (`requires`) and registering `rcarmo.telemetry` into `rcarmo.usage.exporters` for remote Carbon TCP shipping and multi-instance VictoriaMetrics / Graphite queries.
- Increased local SQLite WAL spool and deduplication retention from 7 days to 30 days (`RETENTION_DAYS = 30`).

## [0.2.1] - 2026-12-23

- Added **Enable telemetry pane** preference (now migrated automatically to `rcarmo.usage`).

## [0.2.0] - 2026-12-23

- Added VictoriaMetrics (`/api/v1/export`) and Graphite (`/render`) query support (`queryPort` default `8086`).
