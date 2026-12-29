# Rail slots

`useRailSlots` gives web facets one named portal target per Coding rail, immediately before its footer. Subscriptions uses `subscriptions` at order `10`; PowerToys uses `powertoys-meters` at order `20`. DOM order and visual order agree regardless of which plugin mounts first.

## Adopt a slot

Call the hook from the plugin's existing page controller, after its access and enablement checks. Use a fixed name and numeric order. Each result contains a React key (`id`), a portal target (`slot`), the current footer element (`footer`), and the rail's `collapsed` state.

```tsx
import { createPortal } from "react-dom";
import { useRailSlots } from "../../shared/rail-slot/rail-slot.ts";

function DockController() {
  const mounts = useRailSlots("example-status", 30);
  return mounts.map(({ id, slot, collapsed }) =>
    collapsed ? null : createPortal(<Status />, slot, String(id)),
  );
}
```

The hook loads the shared dock CSS. It leaves the panel, data, polling, Popovers, and visibility rules to the consumer. Subscriptions also owns a separate quota gauge inside the footer beside Inbox; it stays available when its panel is hidden.

## Put one control inside the footer

PowerToys’ active-agents button uses `useRailFooterSlots` from `footer-slot.ts`. Call it from a component that mounts only while there is a control to draw. It creates targets in the footers without creating a dock. The desktop collapse state and phone drawer element are returned with each target; use the drawer as the portal container for an interactive Popover so it stays inside the drawer’s focus boundary.

The controller owns the data and renders each target from the same feed. The hook inserts its target immediately after the native Pi logo (`[data-coding-pi-mark]`) in visual and tab order, without reordering native controls or the quota gauge. It removes the target when the mark is absent or the controller unmounts. It listens for host footer replacements, without scanning the document for unrelated portal updates.

## Host dependency and cleanup

Pi Roam 1.11.0 exposes header and body positions through `CodingRailSections`. The adapter uses the existing `[data-coding-rail-foot]` marker and its immediate parent to locate each footer, including the phone drawer. Desktop collapse is read from the enclosing `[data-coding-sidebar]`. This dependency can be removed when the host exposes a footer slot; the adapter leaves `RailFootView` in place.

A replacement footer in the same parent retains the dock and slot nodes. If a footer disappears, the hook releases its own slot; it recreates the slot when a footer appears. Independent bundles find the same dock through its DOM marker. Use one controller per name: if two overlap during remount, only one owns and renders into the slot at a time. Cleanup removes the dock only after its last slot goes away.

Run the Subscriptions and PowerToys page suites when changing the dock adapter. They cover both plugins independently and together, the host drawer, footer changes, focus, and cleanup in both orders. For the in-footer adapter, run `SELECTED_PLUGINS=powertoys COMPONENT_TEST=active-agents bun run test:plugins`.
