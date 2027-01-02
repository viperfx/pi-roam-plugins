// Close requests for the Webhooks side pane, raised by `rcarmo__webhooks__pane__close` and read by the session's pages
// (session Read). A request asks each page to close its closable Webhooks tabs; it confirms nothing.

import { event, type FacetHost, lit, method, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess } from "@earendil-works/pi-roam/v1/worker";
import { WebhooksPaneClose, WebhooksPaneCloseEvent } from "./contract.ts";
import { webhooksPlugin } from "./plugin.ts";

export const WebhooksPaneCloseRequests = webhooksPlugin.local("pane-close-requests", {
	version: 1,
	params: {},
	members: {
		requested: event(WebhooksPaneCloseEvent),
		close: method(obj({}), obj({ requested: lit(true) })),
	},
});

export function serveWebhooksPaneClose(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(WebhooksPaneCloseRequests, (_params, self) => {
		const requested = self.events<Record<string, never>>();
		return {
			requested,
			close: async () => {
				requested.emit({});
				return { requested: true as const };
			},
		};
	});
	host.serve(
		WebhooksPaneClose,
		(_params, _principal, _admitted, self) => {
			const requests = self.get(WebhooksPaneCloseRequests, {});
			return { requested: () => requests.requested };
		},
		{ admit: admitBySessionAccess(WebhooksPaneClose) },
	);
}
