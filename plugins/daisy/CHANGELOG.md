# Changelog

## [0.1.2] - 2026-12-29

- Put the sunburst directly below a compact toolbar. Move folder and Follow controls into **Scan setup**, and move scan details and actions beside the chart or below it on narrow panes.
- Keep chart bounds and scroll position stable during drill-down and shared-view updates. Show each scan warning once.
- Give each top-level branch a consistent Elanor hue and shade its descendants by depth.

## [0.1.1] - 2026-12-29

- Use native machine and preference controls. Keep the main scan actions in the toolbar and group advanced scan options separately.
- Keep folder and scan option edits local until applied. Report refused shared-view updates and cancellations. Keep a reviewed Send to Agent preview on its original scan during a live refresh.
- Derive chart fills and outlines from Elanor’s active palette. A segment keeps its colour role when its size or position changes.
- Replace the in-pane segment list with **Open in Files** for the current folder. The agent’s segment tools are unchanged.
- Click the centre of the sunburst to go up one level. Keep keyboard focus after zooming, label the zoom percentage against its actual denominator and distinguish partial totals from truncated detail. Draw a full ring when a single segment fills it.

## [0.1.0] - 2026-12-29

- Add Daisy: a storage sunburst pane that scans This device and every machine Pi Roam can connect to (SSH, Radius, Hydra and future machine kinds) with compatible GNU `du` for allocated sizes or a bounded walk for apparent sizes. Managed Pi paths are excluded.
- Add read-only agent tools to list scan targets and summarise storage use, plus pane open and close.
- Extract the sunburst chart as a reusable shared component (`shared/sunburst`) with a pure layout API, adapted from rcarmo/daisy.
- Optional live updates watch eligible folders on This device or poll the machine while an authorised pane is visible. Snapshots and update leases stay in their originating workspace.
- Multiplayer panes: presence chips show who is in the session and which segment they selected, with peer outlines on the chart; a shared view (machine, folder, zoom, selection) can be followed or presented, revision-checked and redacted per viewer by machine access.
- Segment consistency for agents: scans are snapshots with a `scanId`; `rcarmo__daisy__storage__segments` and `rcarmo__daisy__storage__segment` list and describe the same segment ids, paths and sizes the pane shows, with deltas against the previous snapshot. The pane can ask the agent about the selected segment.
- Pane segment explorer with search, sorting, copy-path, changed-segment highlighting and keyboard navigation.
