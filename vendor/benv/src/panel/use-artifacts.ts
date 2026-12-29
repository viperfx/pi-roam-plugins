// The session's artifacts: the things living in it that people open (documents, widgets, boards), the newest first.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import { useRegistry, useSelection } from "@earendil-works/pi-roam/v1/web";
import { ThingPages } from "@earendil-works/pi-roam/v1/web/kit";
import { SessionItems } from "../../contract.ts";

/** The artifacts' list, a page at a time, as `useSelection` answers it. */
export function useArtifacts(session: SessionId) {
	const items = useSelection(SessionItems, { workspace: session });
	const pages = useRegistry(ThingPages);
	if (items.kind !== "ready") return items;
	const rows = items.rows.filter(({ kind }) => {
		const page = pages?.get(kind)?.value;
		return page !== undefined && page.views.length > 0 && page.configuration !== true;
	});
	return { ...items, rows };
}
