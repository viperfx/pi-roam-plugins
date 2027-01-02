import {
	type Caller,
	type Context,
	callerKeyOf,
	invalid,
	type KindName,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { Things } from "@earendil-works/pi-roam/v1/server";

const EDIT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const publicConnectionStamp = (revision: string | null) =>
	revision && EDIT_UUID.test(revision) ? revision : null;

/** Recheck visibility and the exact home. Edit in an inheriting workspace alone is not enough. */
export async function assertConnectionScope(
	things: Pick<import("@earendil-works/pi-roam/v1").Reference<typeof Things>, "answerOf">,
	caller: Caller,
	kind: KindName,
	thing: ThingId,
	home: WorkspaceId,
	scope: WorkspaceId,
	ctx: Context,
) {
	const refused = () => invalid("args", "The saved connection is no longer available for editing here.");
	if (caller.kind !== "person") throw refused();
	const callerKey = callerKeyOf(caller);
	const source = await things.answerOf({ workspace: home, thing, callerKey }, ctx);
	if (source?.kind !== kind || source.depth !== 0 || !source.ticks.includes("edit")) throw refused();
	if (scope !== home) {
		const visible = await things.answerOf({ workspace: scope, thing, callerKey }, ctx);
		if (visible?.kind !== kind || !visible.ticks.includes("use")) throw refused();
	}
	ctx.abortSignal?.throwIfAborted();
}
