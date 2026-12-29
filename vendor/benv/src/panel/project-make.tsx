// The step that makes a project from Pi's "New" sheets. A project is a session's, and a session's only one, so anywhere
// else the step says why it makes none.

import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type MakeProps, useMakeState, useMessages, useThings, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useEffect } from "react";
import { ProjectKind } from "../../contract.ts";
import { messages } from "../../messages.ts";
import { expectProject } from "../chat/known-projects.ts";

const INFO = ["info"] as const;

export function ProjectMake({ workspace, blocked, onState }: MakeProps<Record<never, never>>) {
	const { t } = useMessages(messages);
	const place = useWorkspace(workspace, INFO);
	const kind = place.kind === "ready" ? place.held.data.info.kind : undefined;
	const projects = useThings(workspace, { kind: ProjectKind, from: "here" });
	const has = projects.kind === "ready" ? projects.rows.length > 0 : undefined;
	const makes = kind === SessionWorkspace.name && has === false;
	// `blocked`: Make was pressed. It is off again only when the make was refused.
	useEffect(() => {
		if (makes) expectProject(workspace, blocked);
	}, [workspace, makes, blocked]);
	useMakeState(onState, () => {
		if (kind === undefined || has === undefined) return { kind: "waiting" };
		if (makes) return { kind: "ready", input: {} };
		return { kind: "missing", line: t(kind === SessionWorkspace.name ? "makeSecond" : "makeElsewhere") };
	}, [kind, has, makes, t]);
	return null;
}
