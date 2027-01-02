# Viewport

Keep a private world-space camera per mounted view. Mindmap uses centre-based nodes and a 0.001–4 zoom range; System Map uses corner rectangles and 0.04–4. Convert nodes to rectangles at the boundary. Both render `translate(-x * zoom, -y * zoom) scale(zoom)`.

```ts
import { CameraStore } from './camera.ts';
const camera = new CameraStore({ x: 0, y: 0, zoom: 1 }, { min: 0.04, max: 4 });
camera.panBy(20, 10);
camera.dispose();
```

`geometry.ts` supplies pure conversions, bounds, fitting and visibility. `framing.ts` supplies fit, reveal and optional anchor capture/restore. Supply measured insets and limits; empty or hidden fits return `undefined`. Inject a scheduler to animate; omit it or report reduced motion to jump. Subscriptions include a cause: do not republish remote updates. Consumers own permissions, persistence, presence and follow-cycle prevention. No Pi service is required.

Copied and adapted from Kurowire v0.16.1 commit `869974225e197ad592db5c8f6eea120a32da1650`: `geometry.ts` through `between`, `stores/framing.ts` (`leftAt`, `foundAgain`), `stores/camera.ts` (movement/glide), `stores/signal.ts` (subscription). Fixed grid limits and controls became caller options; React, storage and grid schema were removed. See `../kurowire-MIT.txt`.

Run `bun test shared/viewport` for synthetic geometry and independent view tests. Consumers must separately verify their adapters and access rules.

For finite arithmetic, camera coordinates and box endpoints are limited to ±1e15, view dimensions to 1e7 pixels and zoom limits to 1e-9–1e9. Invalid construction throws `RangeError`; invalid later updates are ignored and valid zooms are clamped to the caller's limits. Fits of malformed or hidden geometry return `undefined`. Do not mutate a store's `value`, `size` or limits directly.
