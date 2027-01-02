// Session-scoped Hardware pane close requests for `rcarmo.telemetry`: the worker tool emits a
// live event; each receiving area closes matching tabs it can (see shared/pane-close).

import { event, type FacetHost, lit, method, obj, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess } from "@earendil-works/pi-roam/v1/worker";
import { TelemetryPaneClose, TelemetryPaneCloseEvent } from "./contract.ts";
import { telemetryPlugin } from "./plugin.ts";

export const TelemetryPaneCloseRequests = telemetryPlugin.local("pane-close-requests", {
	version: 1,
	params: {},
	members: {
		requested: event(TelemetryPaneCloseEvent),
		close: method(obj({}), obj({ requested: lit(true) })),
	},
});

export function serveTelemetryPaneClose(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TelemetryPaneCloseRequests, (_params, self) => {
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
		TelemetryPaneClose,
		(_params, _principal, _admitted, self) => {
			const requests = self.get(TelemetryPaneCloseRequests, {});
			return { requested: () => requests.requested };
		},
		{ admit: admitBySessionAccess(TelemetryPaneClose) },
	);
}
