// The plugin's server side: it registers the grid Selection so the page may read it by name (`useSelection`). It keeps
// no state of its own — the Selection's rows are the things layer's.
// roam-test: keeps no state

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveSelections } from "@earendil-works/pi-roam/v1/server";
import { GridsBelow } from "./contract.ts";

export default defineFacet((host) => {
	serveSelections(host, [GridsBelow]);
});
