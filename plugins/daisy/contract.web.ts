// Web-only side-part token for the `rcarmo.daisy` session storage pane.

import { plugin } from "@earendil-works/pi-roam/v1/web";

const daisyWeb = plugin("rcarmo.daisy");

/** Splittable session Daisy pane (`~side/rcarmo.daisy.pane`). */
export const DaisyPane = daisyWeb.sidePart<undefined>("pane");
