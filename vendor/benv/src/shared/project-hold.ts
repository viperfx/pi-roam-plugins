// A session's project on the page: the project thing living in it, and turning a session into a project.

import { idOf, MyMarks, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type Read, useHeld, useMakeIn, useThing, useThings } from "@earendil-works/pi-roam/v1/web";
import { useCallback } from "react";
import { Listed, ProjectKind } from "../../contract.ts";
import { firstProject } from "./one-project.ts";

const NO_READ = [] as const;

/** Session `session`'s project, reading `read` of it; `none` where it isn't one. */
export function useProject<const R extends Read<(typeof ProjectKind)["contract"]>>(session: SessionId, read: R) {
	const listed = useThings(session, { kind: ProjectKind });
	const row = listed.kind === "ready" ? firstProject(listed.rows.filter(({ from }) => from === null)) : undefined;
	const project = row === undefined ? undefined : idOf(ProjectKind, row);
	const hold = useThing(ProjectKind, session, project, read);
	if (listed.kind !== "ready") return listed;
	return project === undefined ? NOT_ONE : hold;
}

const NOT_ONE = { kind: "none" } as const;

/** The change of the reader's "listed" mark on a session. */
export function listedChange(session: WorkspaceId, value: boolean) {
	return { workspace: session, row: session, mark: Listed.name, value };
}

/** Makes a session a project named `name` and lists it for the reader; `undefined` until their marks are held. */
export function useMakeProject() {
	const makeIn = useMakeIn();
	const marks = useHeld(MyMarks, {}, NO_READ);
	const plain = marks.kind === "ready" ? marks.held.plain : undefined;
	const make = useCallback(
		async (session: WorkspaceId, name: string, ctx: Parameters<typeof makeIn>[3]) => {
			await makeIn(session, ProjectKind, { name, input: {} }, ctx);
			await plain?.set(listedChange(session, true), ctx);
		},
		[makeIn, plain],
	);
	return plain === undefined ? undefined : make;
}
