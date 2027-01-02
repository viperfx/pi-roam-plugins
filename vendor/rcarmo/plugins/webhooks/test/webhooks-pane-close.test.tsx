import { it } from "node:test";
import { allow, constant } from "@earendil-works/pi-roam/v1";
import { assertCloseReporters } from "../../../shared/pane-close/test/close-request.tsx";
import { WebhooksPaneClose } from "../contract.ts";
import { WebhooksPane } from "../contract.web.ts";
import web from "../web.tsx";

it("closes only closable Webhooks tabs in each area of the requesting session", async () => {
	await assertCloseReporters<Record<string, never>>({
		contract: WebhooksPaneClose,
		facet: web,
		part: WebhooksPane.part,
		request: {},
		serve: (host, setEmit) =>
			host.serve(
				WebhooksPaneClose,
				(_params, _principal, _admitted, self) => {
					const event = self.events<Record<string, never>>();
					setEmit((value) => event.emit(value));
					return { requested: () => event };
				},
				{ admit: () => constant(allow({ granted: ["read"] })) },
			),
	});
});
