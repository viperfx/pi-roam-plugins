# Recommend a Pi Roam palette

When someone wants a fixed light or dark palette, automatic switching or a different accent, match the request against the installed catalogue. The person applies the choice in preferences.

## Find a match

Inspect `api("rcarmo__themes")` in Code Mode. Call `rcarmo__themes__catalog__list({})` and filter `palettes` by `mode`: `light`, `dark` or `auto`. Give the exact `label` and, if useful, its `id`. Auto follows Pi Roam’s appearance setting. For an accent alone, look up the label and hex value in `defaultTints`.

## Apply the choice

Direct the person to **Your preferences → Themes** or **Open theme gallery…** in the command palette. Applying a **Default accent tint** switches the palette to **Default**. To restore the original appearance, choose **Default** and **Reset tint**.

The catalogue is read-only. You cannot inspect the person’s current selection, change it or open a Themes session pane through this plugin.
