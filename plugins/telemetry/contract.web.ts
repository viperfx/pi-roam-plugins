// Web-only side-part token for the `rcarmo.telemetry` Hardware meters session pane.

import { plugin } from "@earendil-works/pi-roam/v1/web";

const telemetryWeb = plugin("rcarmo.telemetry");

/** Splittable session Hardware meters pane (`~side/rcarmo.telemetry.pane`). */
export const HardwarePaneToken = telemetryWeb.sidePart<undefined>("pane");
