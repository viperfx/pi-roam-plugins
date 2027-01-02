import { defineFacet, type FacetHost, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { serveDecisions } from "../../shared/decision-request/service.server.ts";
import { decisions } from "./contract.ts";
import { decisionsPlugin } from "./plugin.ts";

export default defineFacet((host: FacetHost<PiRoamPrincipal>, self) => {
	serveDecisions(host, self, decisions, decisionsPlugin.id("decision-store"));
});
