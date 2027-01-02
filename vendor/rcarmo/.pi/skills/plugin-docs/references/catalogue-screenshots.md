# Capture a plugin for the catalogue

Capture the real plugin in Pi Roam with Chromium. Use an isolated test Pi and repeatable fixtures. A catalogue screenshot should show where to find a feature and what it looks like with useful data.

## Set up the state

1. Choose one task and the surface it uses: a Thing, session pane, preferences page or conversation. Keep enough Pi Roam chrome in the frame to show where it lives. Use another capture if one image would make the controls too small to read.
2. Start from an existing browser test under `plugins/<slug>/test/`. Use `stagePlugin` from `scripts/lib/stage-plugin.ts` to keep `plugins/` and `shared/` together. Start the staged plugin with `openPage` from `@earendil-works/pi-roam/v1/testing`. Use `testHarness` when it needs a session. Open the production route with `targetPath`, or use the same buttons a person would use.
3. Set up state through the plugin's contracts or controls. Use named fixtures for people, workspaces, payloads and providers. The real plugin renders these fixtures; an external service can be a stand-in. Never capture a live account, a production URL, a real key or private work. Do not reproduce the UI in a separate HTML page.
4. Clean up after the case: close the page, session and test Pi before removing their temporary source and data. Put screenshot output in a separate scratch directory for review.

## Capture both schemes

- Fix the viewport, device scale, scroll position and crop. Use the same state and dimensions in light and dark. Prefer a desktop viewport for catalogue images and also check that the surface works at phone width. Use separate files for any phone images you publish.
- Wait for a visible sign that data loaded, then for fonts, paint and finite transitions. `matchMedia` confirms the scheme requested by the browser; it can change before the colours on screen finish transitioning. Keep theme changes in the same page so the subject, draft and selection do not change between captures. Check the focus or hover state is deliberate.
- Capture PNGs with `browser.screenshot` or use Chromium's `Page.captureScreenshot` with a fixed clip. Write files only when `PI_ROAM_SHOTS` is set. Keep images unretouched: crop to the relevant view, without moving controls, recolouring them or hiding missing data.

## Reproduce the Steward pair

[Steward's capture case](../../../../plugins/steward/test/settings-shot.test.ts) makes a real Steward Thing backed by the fictional Example Cloud provider. It configures the direct whitelist and a separate set of routed models, then opens the Thing's Settings. It crops both captures below the last routing decision at 960 CSS pixels wide and 2× scale.

Use the Node and Bun versions in `NODE_VERSION` and `BUN_VERSION`, with Chromium on `PATH` or set `CHROMIUM_BIN` to its executable. Run from the repository root:

```sh
bun install --frozen-lockfile --ignore-scripts
shots=$(mktemp -d)
PI_ROAM_BROWSER_TESTS=1 PI_ROAM_SHOTS="$shots" \
  node --import @earendil-works/pi-roam/v1/testing/register \
  --test plugins/steward/test/settings-shot.test.ts
```

Confirm the test passed without skipping, then open `steward-settings.png` and `steward-settings-dark.png` from `$shots`. Both should show the upstream provider, populated direct and routed model pickers, and the Auto classifier, fallback and order. Check that controls and labels fit, the crop ends below the same row, and neither image contains credentials. Re-run a new capture case from a fresh fixture before committing. Compare state and geometry as well as pixels: fonts and Chromium builds can affect raster output.

[Webhooks' browser test](../../../../plugins/webhooks/test/browser.test.ts) shows how to capture several surfaces and check desktop, phone and 320 px layouts in both schemes. It uses the same invocation above with `plugins/webhooks/test/browser.test.ts` as the test file.

## Publish the reviewed pair

Copy only the reviewed pair into `assets/screenshots/`. Name them `<slug>-<surface>.png` and `<slug>-<surface>-dark.png`. Keep the existing names when refreshing a pair. Link the light image from the plugin README with meaningful alt text and an absolute URL under `https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/`. The builder finds the matching dark file and emits a `<picture>` for the catalogue. Do not add `<picture>` to the plugin README.

Run `bun run build:site` and `bun run test:repo`. Check the generated plugin page at desktop and phone widths in both schemes. The two images must have identical dimensions, display the intended scheme and fit the catalogue's media frame. Commit the fixture or capture case, the reviewed PNGs and any README updates. Remove regenerated site output and scratch captures with the worktree; keep only the files needed to repeat the capture.
