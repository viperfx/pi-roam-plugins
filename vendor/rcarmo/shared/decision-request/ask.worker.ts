import { randomUUID } from "node:crypto";
import { contribute, type FacetHost, type PiRoamPrincipal, SessionRequestReceipt } from "@earendil-works/pi-roam/v1";
import { defineExtension, raiseAsAgents, withRequestInvocation } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { Matter } from "./matter.ts";
import { checkNativeInput, type Protocol } from "./protocol.ts";

export function contributeAskPerson(
	host: FacetHost<PiRoamPrincipal>,
	protocol: Protocol,
	extension: string,
	namespace: string,
) {
	contribute(host, extension, (self) => {
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: extension,
				namespace: { name: namespace, description: "Ask a person for a decision in this conversation and Inbox." },
				tools: [
					defineTool({
						name: `${namespace}__ask_person`,
						description:
							"Ask a person to decide one matter with 1–6 questions. Choices need exact distinct options and `suggested` (use [] if none). The receipt is status only, not a reply. Explicit replies arrive later as person input here. Leave the turn if blocked; never poll or ask twice. Use pi__things__workspace__withdraw with the request ID if it is no longer needed.",
						parameters: Matter,
						structuredOutputSchema: SessionRequestReceipt,
						replay: "safe",
						execute: async (matter, api, context) => {
							const input = checkNativeInput({ ...matter, correlation: randomUUID() });
							// Things records the trusted origin with the raise and keeps the original input on an exact retry.
							// Do not make a second worker write from the proposed input, which may not be the stored input.
							const raised = await raiseAsAgents(
								protocol.type,
								{ input, why: "" },
								withRequestInvocation(api, context),
							);
							return answered(raised);
						},
					}),
				],
			}),
		]);
	});
}
