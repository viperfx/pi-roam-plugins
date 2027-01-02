import { defineFacet, type FacetHost, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { contributeAskPerson } from "../../shared/decision-request/ask.worker.ts";
import { serveDelivery } from "../../shared/decision-request/delivery.worker.ts";
import { decisions } from "./contract.ts";
import { decisionsPlugin } from "./plugin.ts";

export default defineFacet((host: FacetHost<PiRoamPrincipal>) => {
	serveDelivery(host, decisions);
	contributeAskPerson(host, decisions, decisionsPlugin.id("ask-person"), "rcarmo__decisions");
});
