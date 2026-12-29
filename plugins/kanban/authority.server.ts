import {
	type Ctx,
	callerKeyOf,
	forbidden,
	idOf,
	invalid,
	isFullPath,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	ThingsList,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, Gives, type Things } from "@earendil-works/pi-roam/v1/server";
import { type MachineHost, type MachineKeep, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import {
	foldersNow,
	inFolders,
	outsideFolders,
	PlaceFoldersOf,
	placeReachNow,
	reachablePath,
} from "@earendil-works/pi-roam/v1/server/files";
import { isKanbanBoardPath, type KanbanSpot, type KanbanSwitch, KanbanToolsKind } from "./contract.ts";

// Called again inside the revision guard. ctx.get references live only for this
// RPC; subscriptions are explicitly stopped even on refusal.
export async function authorizeAgent<T = undefined>(
	session: SessionId,
	spot: KanbanSpot,
	tool: KanbanSwitch,
	things: Reference<typeof Things>,
	keep: MachineKeep,
	ctx: Ctx<PiRoamPrincipal>,
	run?: (host: MachineHost, path: string) => Promise<T>,
) {
	const p = ctx.principal;
	if (p?.kind !== "worker" || p.session !== session) throw forbidden("Kanban requires this session’s worker.");
	const caller = callerOfPrincipal(p),
		callerKey = callerKeyOf(caller),
		workspace = session;
	const gives = await ctx.get(Gives, { workspace, callerKey });
	const answers = await gives.answers.watch(ctx);
	try {
		if (!Object.hasOwn(gives.answers.value, session)) throw forbidden("No access to session.");
		const list = await ctx.get(ThingsList, { workspace, kind: KanbanToolsKind.name, from: "" });
		const rows = await list.list.watch(ctx);
		try {
			const nearest = list.list.value.rows.findLast((row) => !row.hidden);
			const thing = nearest && idOf(KanbanToolsKind, nearest);
			if (!thing) throw forbidden("Kanban tools unavailable here.");
			const answer = await things.answerOf({ workspace, thing, callerKey }, ctx);
			if (!answer?.ticks.includes("use")) throw forbidden("No access to Kanban tools.");
			const write = tool === "change";
			const noEdit = "Changing boards requires File editor on the session-local Kanban override.";
			if (write && (answer.depth !== 0 || !answer.ticks.includes("changeFiles"))) throw forbidden(noEdit);
			const ref = await ctx.get(KanbanToolsKind.contract, { workspace, thing });
			const access = withTicks(ref, "use");
			if (!access) throw forbidden("Kanban tools unavailable here.");
			const off = await access.disabled.watch(ctx);
			try {
				function check() {
					if (
						ref.state.value.kind !== "live" ||
						(withTicks(ref, "use")?.disabled.value.includes(tool) ?? true) ||
						list.list.value.rows.findLast((row) => !row.hidden)?.thing !== thing ||
						!Object.hasOwn(gives.answers.value, workspace)
					)
						throw forbidden(`Kanban ${tool} unavailable or switched off.`);
					if (!gives.answers.value[spot.machine]?.ticks.includes("work"))
						throw forbidden("Kanban requires Work on this machine.");
					if (write && !withTicks(ref, "use", "changeFiles")) throw forbidden(noEdit);
				}
				const { machine, path } = spot;
				if (!isFullPath(path) || !isKanbanBoardPath(path))
					throw invalid("args", "Expected a full .kanban.md path.");
				const reach = await placeReachNow(things, { workspace, machine }, caller, ctx);
				if (reach.kind !== "use") throw forbidden("Kanban requires Work on this machine.");
				check();
				const folders = await foldersNow(await ctx.get(PlaceFoldersOf, { workspace, machine }), ctx);
				if (!inFolders(folders, path)) throw outsideFolders(path);
				const host = await reachMachine(things, keep, workspace, machine, ctx);
				if (!host) throw forbidden("Cannot reach board machine.");
				const canonical = await reachablePath(host, { kind: "read", folders }, workspace, path, ctx);
				if (!inFolders(folders, canonical)) throw outsideFolders(path);
				if (!isKanbanBoardPath(canonical) || ((tool === "change" || tool === "guide") && canonical !== path))
					throw invalid("args", "Board canonical target changed through a symbolic link.");
				const place = await ctx.get(PlaceFoldersOf, { workspace, machine });
				const confined = inFolders(await foldersNow(place, ctx), canonical);
				place.release();
				if (!confined) throw outsideFolders(path);
				if ((await placeReachNow(things, { workspace, machine }, caller, ctx)).kind !== "use")
					throw forbidden("Kanban requires Work on this machine.");
				const fresh = await things.answerOf({ workspace, thing, callerKey }, ctx);
				if (!fresh?.ticks.includes("use") || (write && (fresh.depth !== 0 || !fresh.ticks.includes("changeFiles"))))
					throw forbidden(noEdit);
				check();
				ctx.abortSignal?.throwIfAborted();
				return { host, path: canonical, result: await run?.(host, canonical) };
			} finally {
				await off.stop().catch(() => {});
				ref.release();
			}
		} finally {
			await rows.stop().catch(() => {});
			list.release();
		}
	} finally {
		await answers.stop().catch(() => {});
		gives.release();
	}
}
