// Which artifacts the person opened by hand in a custom view. The panel comes back by itself with the tab shown last,
// and agents and other people change what a tab holds: what the person hasn't opened waits for a press.

import { int, map, type SessionId, type ThingId } from "@earendil-works/pi-roam/v1";
import { usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useCallback } from "react";
import { projectsWeb } from "../../contract.web.ts";

/** By artifact, since the page was loaded: a press on its tab, or on Open. */
const Pressed = projectsWeb.pageSlot<Readonly<Record<string, true>>>("views-pressed", { initial: {} });

/** By widget, the version the person last had open, on this device. */
const Versions = projectsWeb.pageSlot<Readonly<Record<string, number>>>("widgets-opened", {
	initial: {},
	stored: { version: 1, schema: map(int({ min: 0 })) },
});

export function usePressed(session: SessionId) {
	const [pressed, setPressed] = usePageSlot(Pressed, session);
	const press = useCallback(
		(thing: ThingId) => setPressed((before) => ({ ...before, [thing]: true as const })),
		[setPressed],
	);
	/** Takes a press as used: the version opened by it is kept instead. */
	const used = useCallback((thing: ThingId) => setPressed(({ [thing]: _, ...others }) => others), [setPressed]);
	return { pressed, press, used };
}

export function useOpenedVersions(session: SessionId) {
	const [versions, setVersions] = usePageSlot(Versions, session);
	const keep = useCallback(
		(thing: ThingId, version: number) =>
			setVersions((before) => (before[thing] === version ? before : { ...before, [thing]: version })),
		[setVersions],
	);
	return { versions, keep };
}
