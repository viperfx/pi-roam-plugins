import {
	type Ctx,
	callerKeyOf,
	forbidden,
	idOf,
	type PiRoamPrincipal,
	type Reference,
	ThingsList,
	type Watchable,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, Gives, type Things } from "@earendil-works/pi-roam/v1/server";
import { type MindmapToolSwitch, MindmapToolsKind } from "./contract.ts";

async function readOnce<T>(state: Watchable<T>, ctx: Ctx<PiRoamPrincipal>): Promise<T> {
	const handle = await state.watch(ctx);
	try {
		return handle.value;
	} finally {
		await handle.stop();
	}
}

/**
 * Verify the exact nearest in-effect `MindmapToolsKind` Thing for a worker principal:
 * - Binds `principal.session === workspace` (refusing cross-session / cross-workspace calls).
 * - Selects the single nearest non-hidden `MindmapToolsKind` Thing in host order (nearest last;
 *   never searches past a nearer override that denies or disables a switch).
 * - Confirms via `things.answerOf`, `ctx.get(MindmapToolsKind.contract)`, and `withTicks` that
 *   the nearest Thing grants `"use"` and does NOT list `requiredSwitch` in `disabled`.
 * - For file writes (`requireLocalChangeFiles === true`), additionally requires `answer.depth === 0`
 *   (a session-local `MindmapToolsKind` override) AND the explicit `changeFiles` tick
 *   (`atLeast: [admin, MindmapFileEditorRole]`), so default session `editor` and `Viewer + Work` are denied.
 */
export async function assertWorkerToolPolicy(
	things: Reference<typeof Things>,
	workspace: WorkspaceId,
	requiredSwitch: MindmapToolSwitch,
	requireLocalChangeFiles: boolean,
	callCtx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	if (callCtx.principal?.kind !== "worker") {
		throw forbidden("Mindmap worker tool check requires a session worker principal.");
	}
	const session = callCtx.principal.session;
	if (workspace !== session) {
		throw forbidden("Mindmap worker tools may only act within their own session.");
	}

	const agentCaller = callerOfPrincipal(callCtx.principal);
	const accessRef = await callCtx.get(Gives, { workspace: session, callerKey: callerKeyOf(agentCaller) });
	const given = await readOnce(accessRef.answers, callCtx).finally(() => accessRef.release());
	if (!Object.hasOwn(given, session)) {
		throw forbidden("Mindmap tools require access to this session.");
	}
	const list = await callCtx.get(ThingsList, { workspace: session, kind: MindmapToolsKind.name, from: "" });
	const watch = await list.list.watch(callCtx);
	try {
		const currentThing = () => {
			const { rows, moreAfter } = list.list.value;
			if (moreAfter) throw forbidden("Mindmap tool configuration is ambiguous in this session.");
			const row = rows.findLast((row) => !row.hidden);
			return row && idOf(MindmapToolsKind, row);
		};
		const nearest = currentThing();
		if (!nearest) throw forbidden("Mindmap agent tools are disabled in this session.");

		const answer = await things.answerOf(
			{
				workspace: session,
				thing: nearest,
				callerKey: callerKeyOf(agentCaller),
			},
			callCtx,
		);
		if (!answer || answer.kind !== MindmapToolsKind.name || !answer.ticks.includes("use")) {
			throw forbidden("Mindmap agent tools are not granted in this session.");
		}

		if (requireLocalChangeFiles) {
			if (answer.depth !== 0) {
				throw forbidden(
					"Changing mind map files requires a session-local Mindmap override in this session with the File editor role granted to the session’s agents.",
				);
			}
			if (!answer.ticks.includes("changeFiles")) {
				throw forbidden(
					"Changing mind map files requires granting the File editor role to this session’s agents on the session’s Mindmap override.",
				);
			}
		}

		const ref = await callCtx.get(MindmapToolsKind.contract, {
			workspace: session,
			thing: nearest,
		});
		try {
			const checkedRef = requireLocalChangeFiles ? withTicks(ref, "use", "changeFiles") : withTicks(ref, "use");
			if (!checkedRef) {
				throw forbidden(
					requireLocalChangeFiles
						? "Mindmap file-editing permission is not granted on the active Mindmap override."
						: "Mindmap tool access is not granted on the active Mindmap configuration.",
				);
			}
			const changes = await checkedRef.disabled.watch(callCtx);
			try {
				const live = requireLocalChangeFiles ? withTicks(ref, "use", "changeFiles") : withTicks(ref, "use");
				if (!live || ref.state.value.kind !== "live" || currentThing() !== nearest)
					throw forbidden("Mindmap tool access changed in this session.");
				if (live.disabled.value.includes(requiredSwitch))
					throw forbidden(`Mindmap "${requiredSwitch}" tool is switched off in Settings.`);
			} finally {
				await changes.stop().catch(() => {});
			}
		} finally {
			ref.release();
		}
	} finally {
		await watch.stop().catch(() => {});
		list.release();
	}
}
