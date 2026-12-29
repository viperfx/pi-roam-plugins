// Pane-close requests for `rcarmo.daisy`: a close is a request to each receiving
// area, acknowledged with `requested: true` — never a promise a tab closed.

import { event, type FacetHost, lit, method, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess } from "@earendil-works/pi-roam/v1/worker";
import { DaisyPaneClose, DaisyPaneCloseEvent } from "./contract.ts";
import { daisyPlugin } from "./plugin.ts";

export const DaisyPaneCloseRequests = daisyPlugin.local("pane-close-requests", {
	version: 1,
	params: {},
	members: {
		requested: event(DaisyPaneCloseEvent),
		close: method(obj({}), obj({ requested: lit(true) })),
	},
});

export function serveDaisyPaneClose(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(DaisyPaneCloseRequests, (_params, self) => {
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
		DaisyPaneClose,
		(_params, _principal, _admitted, self) => {
			const requests = self.get(DaisyPaneCloseRequests, {});
			return { requested: () => requests.requested };
		},
		{ admit: admitBySessionAccess(DaisyPaneClose) },
	);
}
