import { it } from "node:test";
import { allow, constant } from "@earendil-works/pi-roam/v1";
import { assertCloseReporters } from "../../../shared/pane-close/test/close-request.tsx";
import { SyncthingPaneClose } from "../contract.ts";
import { SyncthingPane } from "../contract.web.ts";
import web from "../web.tsx";

it("closes only closable Syncthing tabs in each area of the requesting session", async () => {
	await assertCloseReporters<{ id: number }>({
		contract: SyncthingPaneClose,
		facet: web,
		part: SyncthingPane.part,
		request: { id: 1 },
		serve: (host, setEmit) =>
			host.serve(
				SyncthingPaneClose,
				(_params, _principal, _admitted, self) => {
					const event = self.events<{ id: number }>();
					setEmit((value) => event.emit(value));
					return { requested: () => event };
				},
				{ admit: () => constant(allow({ granted: ["read"] })) },
			),
	});
});
