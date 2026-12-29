// Web route shape and side-pane token for `rcarmo.webterm`.

import { plugin, type RouteShape } from "@earendil-works/pi-roam/v1/web";
import { encodeShowTerminalId } from "./contract.ts";

export { encodeShowTerminalId };

const webtermWeb = plugin("rcarmo.webterm");

export const webtermRoute: RouteShape<string | undefined> = {
	// Only the bare route requests the default. Malformed explicit routes stay unselected.
	parse: (segments) => ({ value: segments.length > 1 ? "" : segments[0], inner: [] }),
	// Shows uses the empty string to request the bare pane.
	format: (terminalId) => (terminalId ? [terminalId] : []),
};

export const WebtermPane = webtermWeb.sidePart<string | undefined>("pane");
