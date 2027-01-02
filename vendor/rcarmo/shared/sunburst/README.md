# Sunburst

Draw a weighted tree as concentric rings: each segment's angle is its share of its parent, deeper rings are smaller parts of the whole. Daisy uses it for storage scans; the same chart fits backup repositories, container layers or any other size breakdown. The caller owns data access, permissions, labels and actions. The chart makes no requests. It assigns one colour role to each top-level branch and shades its descendants toward the theme surface. Zooming preserves the branch hue and absolute-depth shade. It uses Elanor’s six data-visualisation tokens in OKLCH, so the active palette repaints the chart without changing its layout or zoom. Separators use the surface role, selected and focused borders use Elanor’s information and focus roles, and peer outlines use the caller’s themed presence colours. The pointed-at segment gets a two-tone outline above the other arcs without adding a pointer target.

1. Build a tree of `{ name, size, children?, kind?, id? }` nodes. `size` is each node's whole weight, including its children; leftover weight stays empty so shares stay honest.
2. In the web facet, import `Sunburst` from `shared/sunburst/sunburst.tsx` and pass the tree plus caller-supplied `labels` (chart name, accessible summary, breadcrumb root, go-up label, per-segment label, size formatter). Nothing user-visible is hard-coded.
3. React to `onSelect(node, path)` when a segment is chosen and `onHover(node | null)` for hover or keyboard focus. Zoom is internal by default. Pass `zoomPath` (node ids) to control it from outside, for example in a shared view. Pass `selectedId`, `highlightedIds` (dashed outlines) or `peerSegments` (outlines in the viewers' colours) to mark segments.

Arrow keys move between segments; Home and End jump to the first and last. Enter or Space zooms in and focuses the first segment, or the current breadcrumb if there are no segments. When zoomed in, click or activate the centre to go up one level. Escape also steps back while focus is in the chart or breadcrumb. Activating an ancestor breadcrumb with the keyboard also returns focus to the segment you zoomed from, when it is visible. Pointer and external zoom changes do not move focus programmatically. For controlled keyboard zoom, apply the chosen `zoomPath` in `onSelect` so the focus change and the new path commit together.

```tsx
<Sunburst
    root={tree}
    labels={{
        chart: "Storage sunburst for /home",
        summary: "Total 42 GiB. Largest: Videos 18 GiB.",
        root: "/home",
        zoomOut: (parent) => `Go up to ${parent}`,
        segment: (node, fraction) => `${node.name}, ${formatBytes(node.size)}`,
        formatSize: formatBytes,
    }}
    onSelect={(node) => setSelected(node)}
/>
```

For layout without React, import `layoutSunburst`, `arcPath` and `sunburstColor` from `shared/sunburst/sunburst.ts`. They are pure functions with no host imports, so server code and tests can use them too. The breadcrumb and summary sit below the fixed square SVG. Pass `labels.hint` to show shorter instructions while keeping `labels.summary` as the SVG title. Long folder names may be shortened visually; their full names remain available to assistive technology and in breadcrumb tooltips.

To test the keyboard interaction in Chromium with fixture data, run `SELECTED_PLUGINS=daisy COMPONENT_TEST=daisy-sunburst bun run test:plugins`.

The layout and interaction are adapted from [rcarmo/daisy](https://github.com/rcarmo/daisy) (MIT), the standalone disk-usage sunburst this component generalises.
