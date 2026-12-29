// Which project is a session's, for the page, the server and the agents alike. A session has one; where a move or an
// earlier version left it two, all of them work with the first and the others stay untouched. No page code.

import {
	type Ctx,
	idOf,
	type PiRoamPrincipal,
	type ThingId,
	ThingsList,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ProjectKind } from "../../contract.ts";

/** The first made of the project things living in a session (ids rise with time), whatever order they come in. */
export function firstProject<T extends { readonly thing: string }>(living: readonly T[]): T | undefined {
	return living.reduce<T | undefined>(
		(first, one) => (first === undefined || one.thing < first.thing ? one : first),
		undefined,
	);
}

/** The project of `workspace`, looked up once on the server. */
export async function projectIn(workspace: WorkspaceId, ctx: Ctx<PiRoamPrincipal>): Promise<ThingId | undefined> {
	const things = await ctx.get(ThingsList, { workspace, kind: ProjectKind.name, from: "here" });
	try {
		// The list is sent only while followed: one look, then let go.
		const listed = await things.list.watch(ctx);
		const first = firstProject(listed.value.rows);
		await listed.stop();
		return first === undefined ? undefined : idOf(ProjectKind, first);
	} finally {
		things.release();
	}
}
