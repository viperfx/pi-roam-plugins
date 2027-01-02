import { it } from "node:test";
import { allow, constant } from "@earendil-works/pi-roam/v1";
import { assertCloseReporters } from "../../../shared/pane-close/test/close-request.tsx";
import { TelemetryPaneClose } from "../contract.ts";
import { HardwarePaneToken } from "../contract.web.ts";
import web from "../web.tsx";

it("closes only closable Hardware tabs in each area of the requesting session without mounting meters", async () => {
	await assertCloseReporters<Record<string, never>>({
		contract: TelemetryPaneClose,
		facet: web,
		part: HardwarePaneToken.part,
		request: {},
		serve: (host, setEmit) =>
			host.serve(
				TelemetryPaneClose,
				(_params, _principal, _admitted, self) => {
					const requested = self.events<Record<string, never>>();
					setEmit((value) => requested.emit(value));
					return { requested: () => requested };
				},
				{ admit: () => constant(allow({ granted: ["read"] })) },
			),
	});
});
