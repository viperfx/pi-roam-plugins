import {
	BACKGROUND_CONTEXT,
	type Ctx,
	forbidden,
	type PiRoamPrincipal,
	uuidv7,
	type WorkspaceId,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	type CursorTarget,
	createCursorMemory,
	enclosingCursorRegion,
	walkCursorTargets,
} from "../../shared/presence-cursor/motion.ts";
import {
	applyMindmapOperations,
	type MindmapChangeResult,
	type MindmapDocument,
	MindmapGuidance,
	type MindmapGuide,
	type MindmapOperation,
	MindmapRoom,
} from "./contract.ts";
import { computeMindmapLayout, type PositionedMindmapNode } from "./layout.ts";
import { findParent } from "./mindmap-model.ts";

export interface AnchoredNodeMeta {
	readonly nodeId: string;
	readonly postNodeId?: string | undefined;
	readonly nodeCenterX: number;
	readonly nodeCenterY: number;
	readonly offsetX: number;
	readonly offsetY: number;
}

const cursorMemory = createCursorMemory(30_000);
let globalPulseSeq = 1;

function nextPulse(): number {
	const v = globalPulseSeq;
	globalPulseSeq = (globalPulseSeq % 1_000_000) + 1;
	return v;
}

function nodeAnchorTarget(positioned: PositionedMindmapNode, exactCorner = false): CursorTarget<AnchoredNodeMeta> {
	const offsetX = Math.round((positioned.width / 2 - 10) * 10) / 10;
	const offsetY = exactCorner ? Math.round((-positioned.height / 2 + 6) * 10) / 10 : 4;
	return {
		x: Math.round((positioned.x + offsetX) * 10) / 10,
		y: Math.round((positioned.y + offsetY) * 10) / 10,
		box: {
			x: positioned.x - positioned.width / 2,
			y: positioned.y - positioned.height / 2,
			w: positioned.width,
			h: positioned.height,
		},
		data: {
			nodeId: positioned.id,
			nodeCenterX: positioned.x,
			nodeCenterY: positioned.y,
			offsetX,
			offsetY,
		},
	};
}

/**
 * Plan cursor targets across the nodes touched by a semantic `operations` batch.
 * Uses node-anchored offsets so viewers with different pane widths or read-only layout previews
 * observe the Agent arrow landing on the exact target node card.
 */
export function planOperationCursorTargets(
	beforeDoc: MindmapDocument,
	operations: readonly MindmapOperation[],
): CursorTarget<AnchoredNodeMeta>[] {
	let previewApplied: ReturnType<typeof applyMindmapOperations>;
	try {
		previewApplied = applyMindmapOperations(beforeDoc, operations);
	} catch {
		return [];
	}

	const beforeLayout = computeMindmapLayout(beforeDoc);
	return previewApplied.steps.flatMap((step) => {
		// While the edit is still pending, every landing must identify a visible node
		// in the base revision. New nodes can only point to their surviving ancestor.
		let id = step.removedNodeId ?? step.targetNodeId;
		let node = id ? beforeLayout.nodeById.get(id) : undefined;
		while (id && !node) {
			id = findParent(previewApplied.document.root, id)?.parent.id;
			node = id ? beforeLayout.nodeById.get(id) : undefined;
		}
		node ??= beforeLayout.nodes[0];
		if (!node) return [];
		const base = nodeAnchorTarget(node);
		return [{ ...base, data: { ...base.data!, postNodeId: step.targetNodeId } }];
	});
}

/**
 * Walk the Agent cursor across `targets` when at least one human viewer is watching `MindmapRoom`,
 * then execute `commit()`. Always cleans up the temporary presence tab, and clears the pointer on
 * cancellation or failure so no phantom presence remains.
 */
export async function walkMindmapEdit(options: {
	readonly workspace: WorkspaceId;
	readonly machine: MachineId;
	readonly path: string;
	readonly revision: string;
	readonly targets: readonly CursorTarget<AnchoredNodeMeta>[];
	readonly animate: boolean;
	readonly commit: () => Promise<MindmapChangeResult>;
	readonly ctx: Ctx<PiRoamPrincipal>;
}): Promise<MindmapChangeResult> {
	const { workspace, machine, path, revision, targets, animate, commit, ctx } = options;
	const roomKey = `${workspace}\0${machine}\0${path}\0${revision}`;

	if (!animate || targets.length === 0) {
		return await commit();
	}

	let roomRef: Awaited<ReturnType<typeof ctx.get<typeof MindmapRoom>>> | undefined;
	try {
		roomRef = await ctx.get(MindmapRoom, { workspace, machine, path });
	} catch {
		return await commit();
	}

	try {
		const readable = withTicks(roomRef, "worker");
		if (!readable) {
			return await commit();
		}

		const hereList = (await readable.inspect({}, ctx).catch(() => null))?.here ?? [];
		const hasHumanWatcher = hereList.some((v) => v.by.kind === "person");
		if (!hasHumanWatcher) {
			return await commit();
		}

		const tab = `agent-${uuidv7()}`;
		const viewport = enclosingCursorRegion(targets, 56);
		await readable
			.look(
				{
					tab,
					revision,
					cursor: null,
					viewport,
					selectedNodeId: targets[0]?.data?.nodeId ?? null,
					point: null,
					highlights: [],
				},
				ctx,
			)
			.catch(() => null);

		let lastAnchor: AnchoredNodeMeta | undefined;
		let committedRevision: string | undefined;

		try {
			const end = await walkCursorTargets({
				targets,
				from: cursorMemory.get(roomKey),
				signal: ctx.abortSignal,
				move: (pt) =>
					readable
						.point(
							{
								tab,
								revision,
								at: {
									x: pt.x,
									y: pt.y,
								},
							},
							ctx,
						)
						.catch(() => null),
				onTarget: (target) => {
					lastAnchor = target.data;
					if (!target.data) return null;
					return readable
						.point(
							{
								tab,
								revision,
								at: {
									x: target.x,
									y: target.y,
									nodeId: target.data.nodeId,
									offsetX: target.data.offsetX,
									offsetY: target.data.offsetY,
								},
								pulse: nextPulse(),
							},
							ctx,
						)
						.catch(() => null);
				},
			});
			if (end) {
				cursorMemory.set(roomKey, end);
			}

			ctx.abortSignal?.throwIfAborted();
			const result = await commit();
			// A successful batch may renumber shorthand IDs. Never publish the old
			// positional ID on the new revision (or an anchor for a deleted node).
			if (result.ok && result.revision !== revision && lastAnchor?.postNodeId) {
				const candidate = lastAnchor.postNodeId;
				const nodeId = result.idRemaps.find((r) => r.from === candidate)?.to ?? candidate;
				if (!result.removedNodeIds.includes(candidate)) {
					const point = {
						tab,
						revision: result.revision,
						at: { x: 0, y: 0, nodeId, offsetX: lastAnchor.offsetX, offsetY: lastAnchor.offsetY },
						pulse: nextPulse(),
					};
					const published = await readable.point(point, ctx).then(
						() => true,
						() => false,
					);
					if (published) committedRevision = result.revision;
				}
			}
			return result;
		} finally {
			const cleanCtx = withAbortSignal(AbortSignal.timeout(2_000), BACKGROUND_CONTEXT);
			await readable.leave({ tab }, cleanCtx).catch(() => null);
			await readable.point({ tab, revision, at: null }, cleanCtx).catch(() => null);
			if (ctx.abortSignal?.aborted && committedRevision)
				await readable.point({ tab, revision: committedRevision, at: null }, cleanCtx).catch(() => null);
		}
	} finally {
		roomRef.release();
	}
}

/** Order the call at the server before any asynchronous target lookup in the worker. */
export async function withMindmapGuideRequest<T>(
	workspace: WorkspaceId,
	ctx: Ctx<PiRoamPrincipal>,
	run: (request: string) => Promise<T>,
): Promise<T> {
	if (ctx.principal?.kind !== "worker" || ctx.principal.session !== workspace)
		throw forbidden("Mind map guidance requires its own session worker.");
	const relay = await ctx.get(MindmapGuidance, { workspace });
	let request: string | undefined;
	try {
		request = await relay.reserve({}, ctx);
		ctx.abortSignal?.throwIfAborted();
		return await run(request);
	} finally {
		if (request)
			await relay
				.discard({ request }, withAbortSignal(AbortSignal.timeout(2_000), BACKGROUND_CONTEXT))
				.catch(() => null);
		relay.release();
	}
}

/**
 * Publish or clear live ephemeral agent guidance (`point`, `highlight`, `annotate`, `clear`)
 * with natural cursor gliding when watched and guaranteed cleanup on abort/error.
 */
export async function walkMindmapGuide(options: {
	readonly workspace: WorkspaceId;
	readonly machine: MachineId;
	readonly path: string;
	readonly doc: MindmapDocument | null;
	readonly guide: MindmapGuide;
	readonly request?: string;
	readonly ctx: Ctx<PiRoamPrincipal>;
}): Promise<void> {
	const { workspace, machine, path, doc, guide, ctx, request } = options;
	if (!request) return withMindmapGuideRequest(workspace, ctx, (request) => walkMindmapGuide({ ...options, request }));
	const roomKey = `${workspace}\0${machine}\0${path}\0${guide.revision}`;
	const roomRef = await ctx.get(MindmapRoom, { workspace, machine, path });
	try {
		ctx.abortSignal?.throwIfAborted();
		const editable = withTicks(roomRef, "worker");
		if (!editable) {
			throw new Error("Mindmap guidance requires access to the map in this session.");
		}

		if (guide.clear || !doc) {
			await editable.guide({ ...guide, request }, ctx);
			cursorMemory.clear(roomKey);

			return;
		}

		const tab = await editable.stageGuide({ revision: guide.revision, request }, ctx);
		try {
			ctx.abortSignal?.throwIfAborted();
			const layout = computeMindmapLayout(doc);
			const orderedIds: string[] = [];
			const seen = new Set<string>();
			const pushNodeId = (id: string | null | undefined) => {
				if (!id || seen.has(id)) return;
				seen.add(id);
				orderedIds.push(id);
			};

			for (const id of guide.highlights ?? []) {
				if (id !== guide.point) pushNodeId(id);
			}
			for (const c of guide.callouts ?? []) {
				if (c.nodeId !== guide.point) pushNodeId(c.nodeId);
			}
			if (guide.point) pushNodeId(guide.point);
			if (guide.selectedNodeId) pushNodeId(guide.selectedNodeId);

			const hereList = (await editable.inspect({}, ctx).catch(() => null))?.here ?? [];
			ctx.abortSignal?.throwIfAborted();
			const hasHumanWatcher = hereList.some((v) => v.by.kind === "person");
			const targets = orderedIds
				.map((id) => layout.nodeById.get(id))
				.filter((n): n is PositionedMindmapNode => n !== undefined)
				.map((n) => nodeAnchorTarget(n, true));

			if (!hasHumanWatcher || targets.length === 0) {
				await editable.guide({ ...guide, stage: tab }, ctx);
				if (guide.point === null) {
					cursorMemory.clear(roomKey);
				}
				return;
			}

			const viewport = enclosingCursorRegion(targets, 56);
			await editable.look(
				{
					tab,
					revision: guide.revision,
					cursor: null,
					viewport,
					selectedNodeId: guide.selectedNodeId ?? guide.point ?? orderedIds[0] ?? null,
					point: null,
					highlights: [],
				},
				ctx,
			);

			const end = await walkCursorTargets({
				targets,
				from: cursorMemory.get(roomKey),
				signal: ctx.abortSignal,
				move: (pt) =>
					editable.point({ tab, revision: guide.revision, at: { x: pt.x, y: pt.y } }, ctx).catch(() => null),
				onTarget: (target) => {
					ctx.abortSignal?.throwIfAborted();
					if (!target.data) return null;
					return editable.point(
						{
							tab,
							revision: guide.revision,
							at: {
								x: target.x,
								y: target.y,
								nodeId: target.data.nodeId,
								offsetX: target.data.offsetX,
								offsetY: target.data.offsetY,
							},
							pulse: nextPulse(),
						},
						ctx,
					);
				},
			});
			if (end) cursorMemory.set(roomKey, end);
			ctx.abortSignal?.throwIfAborted();
			await editable.guide({ ...guide, stage: tab }, ctx);
		} finally {
			const cleanCtx = withAbortSignal(AbortSignal.timeout(2_000), BACKGROUND_CONTEXT);
			await editable.leave({ tab }, cleanCtx).catch(() => null);
			await editable.point({ tab, revision: guide.revision, at: null }, cleanCtx).catch(() => null);
		}
	} finally {
		roomRef.release();
	}
}
