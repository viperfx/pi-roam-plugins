import { defineFacet } from "@earendil-works/pi-roam/v1";
import { requestForm } from "@earendil-works/pi-roam/v1/web";
import { decisionRequestForm } from "../../shared/decision-request/form.web.tsx";
import { decisionRequestMessages } from "../../shared/decision-request/messages.ts";
import { decisions } from "./contract.ts";
import { DecisionsIcon } from "./icon.tsx";
import { decisionsPlugin } from "./plugin.ts";

export default defineFacet((_host, self) => {
	requestForm(self, decisions.type, decisionRequestForm(decisions, decisionRequestMessages(decisionsPlugin)), {
		keepDraft: true,
		icon: DecisionsIcon,
	});
});
