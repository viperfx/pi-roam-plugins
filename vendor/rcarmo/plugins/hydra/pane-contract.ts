import { bool, int, obj, oneOf, Session, SessionId } from "@earendil-works/pi-roam/v1";
import { REFRESH_SCALES, type RefreshScale } from "../../shared/resource-dashboard/refresh.ts";
import { hydraPlugin } from "./plugin.ts";

export const HYDRA_PANE_KEY = "pane";

export const HydraPanePreference = hydraPlugin.preference<boolean>(HYDRA_PANE_KEY, {
	version: 1,
	schema: bool(),
	default: true,
});

export const HydraTimeframePreference = hydraPlugin.preference<RefreshScale>("default-timeframe", {
	version: 1,
	schema: oneOf(...REFRESH_SCALES),
	default: "hour",
});

// A live request, not a saved layout change or confirmation of closure.
export const HydraPaneCloseEvent = obj({ id: int({ min: 1 }) });
export const HydraPaneClose = hydraPlugin.remote("pane-close", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	events: { requested: HydraPaneCloseEvent },
	ticks: { read: { gives: ["requested"] } },
});
