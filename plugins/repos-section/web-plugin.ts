// The plugin's name maker on the page: it declares the plugin's page slots (`pageSlot`), which only `/v1/web`'s maker
// can. A module of its own that imports nothing of the plugin's, so every file declaring a page slot imports it
// without a cycle.

import { plugin } from "@earendil-works/pi-roam/v1/web";

/** The maker of the plugin's names on the page. */
export const reposWeb = plugin("viperfx.repos");
