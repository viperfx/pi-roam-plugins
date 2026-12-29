// Opens the project panel beside a project's conversation the first time the person sees it on this device, without
// taking the focus. Closed after that, it stays closed: the area's "+" menu has it. Draws nothing.

import { bool, type SessionId } from "@earendil-works/pi-roam/v1";
import { slotOf, useHost, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useSyncExternalStore } from "react";
import { projectsWeb, ThreadsPane } from "../../contract.web.ts";
import { useProject } from "../shared/project-hold.ts";

const NO_READ = [] as const;

/** Whether the panel was opened for a session, by its id. */
const Opened = projectsWeb.pageSlot<boolean>("threads-opened", {
	initial: false,
	stored: { version: 1, schema: bool() },
});

export function OpenThreads({ where }: ComposerButtonProps) {
	return where.session === undefined ? null : <OpenOnce session={where.session} />;
}

function OpenOnce({ session }: { readonly session: SessionId }) {
	const project = useProject(session, NO_READ);
	const side = useSessionSide();
	const [opened, setOpened] = usePageSlot(Opened, session);
	// Until the stored value is read, `false` says nothing.
	const { subscribe, ready } = slotOf(useHost(), Opened, session);
	const known = useSyncExternalStore(subscribe, ready);
	const due = known && !opened && side !== undefined && project.kind === "ready";
	useEffect(() => {
		if (!due) return;
		setOpened(true);
		side?.open(ThreadsPane, undefined, { focus: false });
	}, [due, side, setOpened]);
	return null;
}
