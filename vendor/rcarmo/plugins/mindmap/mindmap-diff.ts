import {
	allReservedIds,
	cloneMindmapDocument,
	cloneMindmapNode,
	collectNodeIds,
	createUniqueNodeId,
	describeNodeTitle,
	findNode,
	findParent,
	promoteNode,
	reorderSibling,
	reparentNode,
	resetNodePositions,
} from "./mindmap-model.ts";
import {
	MINDMAP_LAYOUTS,
	MINDMAP_MAX_BYTES,
	MINDMAP_MAX_COORD,
	type MindmapDocument,
	type MindmapLayout,
	type MindmapLink,
	type MindmapNode,
	type MindmapPosition,
	type MindmapSide,
	parseMindmapYaml,
	serializeMindmapYaml,
	validateMindmapDocument,
} from "./yaml-codec.ts";

export type MindmapOperation =
	| {
			readonly op: "addNode";
			readonly parentId: string;
			readonly id?: string | undefined;
			readonly text: string;
			readonly index?: number | undefined;
			readonly side?: MindmapSide | undefined;
			readonly collapsed?: boolean | undefined;
			readonly image?: string | undefined;
			readonly position?: MindmapPosition | undefined;
	  }
	| {
			readonly op: "updateNode";
			readonly id: string;
			readonly text?: string | undefined;
			readonly side?: MindmapSide | null | undefined;
			readonly collapsed?: boolean | null | undefined;
			readonly image?: string | null | undefined;
			readonly position?: MindmapPosition | null | undefined;
	  }
	| {
			readonly op: "moveNode";
			readonly id: string;
			readonly newParentId: string;
			readonly index?: number | undefined;
			readonly side?: MindmapSide | undefined;
	  }
	| {
			readonly op: "reorderNode";
			readonly id: string;
			readonly delta?: -1 | 1 | undefined;
			readonly index?: number | undefined;
	  }
	| {
			readonly op: "promoteNode";
			readonly id: string;
	  }
	| {
			readonly op: "deleteNode";
			readonly id: string;
			readonly mode?: "subtree" | "reparentChildren" | undefined;
	  }
	| {
			readonly op: "upsertLink";
			readonly from: string;
			readonly to: string;
			readonly label?: string | null | undefined;
	  }
	| {
			readonly op: "removeLink";
			readonly from: string;
			readonly to: string;
	  }
	| {
			readonly op: "setLayout";
			readonly layout: MindmapLayout;
			readonly resetPositions?: boolean | undefined;
	  };

export interface MindmapOperationStep {
	readonly targetNodeId?: string | undefined;
	readonly removedNodeId?: string | undefined;
}

export interface AppliedMindmapOperations {
	readonly document: MindmapDocument;
	readonly yaml: string;
	readonly createdIds: readonly string[];
	readonly touchedNodeIds: readonly string[];
	readonly removedNodeIds: readonly string[];
	readonly touchedLinks: readonly { readonly from: string; readonly to: string }[];
	readonly steps: readonly MindmapOperationStep[];
	readonly idRemaps: readonly { readonly from: string; readonly to: string }[];
	readonly persistedDocument: MindmapDocument;
	readonly diff: MindmapDiff;
}

export interface DeletedNodeSummary {
	readonly id: string;
	readonly title: string;
	readonly parentId: string | null;
}

export interface MindmapDiff {
	readonly addedNodeIds: readonly string[];
	readonly updatedNodeIds: readonly string[];
	readonly movedNodeIds: readonly string[];
	readonly deletedNodes: readonly DeletedNodeSummary[];
	readonly addedLinks: readonly MindmapLink[];
	readonly updatedLinks: readonly MindmapLink[];
	readonly removedLinks: readonly { readonly from: string; readonly to: string }[];
	readonly layoutChanged?: { readonly from: MindmapLayout; readonly to: MindmapLayout } | undefined;
	readonly summary: string;
}

export const MAX_MINDMAP_OPERATIONS = 64;

function hasOuterWhitespace(raw: string): boolean {
	return raw.trim() !== raw;
}

function validateCoordPair(pos: MindmapPosition, label: string): void {
	if (
		typeof pos.x !== "number" ||
		typeof pos.y !== "number" ||
		!Number.isFinite(pos.x) ||
		!Number.isFinite(pos.y) ||
		Math.abs(pos.x) > MINDMAP_MAX_COORD ||
		Math.abs(pos.y) > MINDMAP_MAX_COORD
	) {
		throw new Error(`${label} coordinates must be finite numbers within ±${MINDMAP_MAX_COORD}.`);
	}
}

function mapTreeNodes(node: MindmapNode, fn: (n: MindmapNode) => MindmapNode): MindmapNode {
	const nextChildren = node.children.map((child) => mapTreeNodes(child, fn));
	const base = nextChildren.every((c, idx) => c === node.children[idx]) ? node : { ...node, children: nextChildren };
	return fn(base);
}

function balancedSideForRoot(root: MindmapNode): MindmapSide {
	let left = 0;
	let right = 0;
	for (let i = 0; i < root.children.length; i += 1) {
		const side = root.children[i]!.side ?? (i % 2 === 0 ? "right" : "left");
		if (side === "left") left += 1;
		else right += 1;
	}
	return left < right ? "left" : "right";
}

/**
 * Apply 1..64 bounded semantic operations transactionally to a cloned `MindmapDocument`.
 * Throws a descriptive `Error` if any operation is invalid or if the resulting document
 * violates Mindmap's structural or 2 MiB YAML byte limits.
 */
export function applyMindmapOperations(
	sourceDoc: MindmapDocument,
	operations: readonly MindmapOperation[],
): AppliedMindmapOperations {
	if (operations.length === 0) {
		throw new Error("Supply at least one mind map operation.");
	}
	if (operations.length > MAX_MINDMAP_OPERATIONS) {
		throw new Error(`At most ${MAX_MINDMAP_OPERATIONS} operations may run in one batch.`);
	}

	let current = cloneMindmapDocument(sourceDoc);
	const createdIds: string[] = [];
	const steps: MindmapOperationStep[] = [];

	for (let i = 0; i < operations.length; i += 1) {
		const op = operations[i]!;
		const stepLabel = `operations[${i}] (${op.op})`;
		// Reject malformed strings even if a later operation would remove them again.
		for (const [field, value] of Object.entries(op)) {
			if (typeof value === "string" && (!value.isWellFormed() || value.includes("\0")))
				throw new Error(`${stepLabel}: ${field} must be a valid UTF-8 string without NUL bytes.`);
		}

		switch (op.op) {
			case "addNode": {
				const parent = findNode(current.root, op.parentId);
				if (!parent) {
					throw new Error(`${stepLabel}: unknown parent node "${op.parentId}".`);
				}
				if (typeof op.text !== "string" || op.text.includes("\0")) {
					throw new Error(`${stepLabel}: node text must be a valid UTF-8 string without NUL bytes.`);
				}
				const liveIds = collectNodeIds(current.root);
				const reserved = allReservedIds(current);
				let nodeId: string;
				if (op.id !== undefined) {
					if (!op.id.trim() || hasOuterWhitespace(op.id) || op.id.includes("\0")) {
						throw new Error(
							`${stepLabel}: explicit node id "${op.id}" must be non-empty without leading/trailing whitespace.`,
						);
					}
					if (liveIds.has(op.id) || reserved.has(op.id)) {
						throw new Error(`${stepLabel}: node id "${op.id}" already exists or is reserved.`);
					}
					nodeId = op.id;
				} else {
					nodeId = createUniqueNodeId(current, "node", reserved);
				}
				reserved.add(nodeId);

				if (op.position !== undefined) {
					validateCoordPair(op.position, stepLabel);
				}
				if (op.side !== undefined && op.side !== "left" && op.side !== "right") {
					throw new Error(`${stepLabel}: invalid side "${String(op.side)}".`);
				}

				const resolvedSide: MindmapSide | undefined =
					op.side ??
					(op.parentId === current.root.id && current.layout === "horizontal-tree"
						? balancedSideForRoot(current.root)
						: undefined);

				const createdNode: MindmapNode = {
					id: nodeId,
					text: op.text,
					children: [],
					...(resolvedSide ? { side: resolvedSide } : {}),
					...(op.collapsed !== undefined ? { collapsed: op.collapsed } : {}),
					...(op.image !== undefined ? { image: op.image } : {}),
					...(op.position ? { position: { x: op.position.x, y: op.position.y } } : {}),
					...(op.id !== undefined ? { sourceExplicitId: true as const } : {}),
					instanceToken: Symbol(nodeId),
				};

				const nextRoot = mapTreeNodes(current.root, (n) => {
					if (n.id !== op.parentId) return n;
					const nextChildren = [...n.children];
					const insertAt =
						op.index === undefined
							? nextChildren.length
							: Math.max(0, Math.min(nextChildren.length, Math.trunc(op.index)));
					nextChildren.splice(insertAt, 0, createdNode);
					if (n.collapsed === true) {
						const { collapsed: _c, ...rest } = n;
						return { ...rest, children: nextChildren };
					}
					return { ...n, children: nextChildren };
				});

				current = { ...current, root: nextRoot, reservedIds: reserved };
				createdIds.push(nodeId);
				steps.push({ targetNodeId: nodeId });
				break;
			}

			case "updateNode": {
				const target = findNode(current.root, op.id);
				if (!target) {
					throw new Error(`${stepLabel}: unknown node "${op.id}".`);
				}
				if (op.text !== undefined && (typeof op.text !== "string" || op.text.includes("\0"))) {
					throw new Error(`${stepLabel}: node text must be a valid UTF-8 string without NUL bytes.`);
				}
				if (op.id === current.root.id && op.collapsed === true) {
					throw new Error(`${stepLabel}: root node cannot be collapsed.`);
				}
				if (op.position !== undefined && op.position !== null) {
					validateCoordPair(op.position, stepLabel);
				}
				if (op.image?.includes("\0")) {
					throw new Error(`${stepLabel}: image value cannot contain NUL bytes.`);
				}

				const nextRoot = mapTreeNodes(current.root, (n) => {
					if (n.id !== op.id) return n;
					const nextSide = op.side === undefined ? n.side : (op.side ?? undefined);
					const nextCollapsed =
						op.collapsed === undefined ? n.collapsed : op.collapsed === null ? undefined : op.collapsed;
					const nextImage = op.image === undefined ? n.image : op.image === null ? undefined : op.image;
					const nextPos =
						op.position === undefined
							? n.position
							: op.position === null
								? undefined
								: { x: op.position.x, y: op.position.y };
					return {
						id: n.id,
						text: op.text !== undefined ? op.text : n.text,
						children: n.children,
						...(nextSide ? { side: nextSide } : {}),
						...(nextCollapsed !== undefined ? { collapsed: nextCollapsed } : {}),
						...(nextImage !== undefined ? { image: nextImage } : {}),
						...(nextPos ? { position: nextPos } : {}),
						...(n.textQuote ? { textQuote: n.textQuote } : {}),
						...(n.textKey ? { textKey: n.textKey } : {}),
						...(n.explicitEmptyChildren ? { explicitEmptyChildren: true } : {}),
						...(n.sourceExplicitId ? { sourceExplicitId: true } : {}),
						instanceToken: n.instanceToken,
					};
				});

				current = { ...current, root: nextRoot, reservedIds: allReservedIds(current) };
				steps.push({ targetNodeId: op.id });
				break;
			}

			case "moveNode": {
				const moved = reparentNode(current, op.id, op.newParentId, op.index);
				if (!moved.ok) {
					if (moved.reason === "unchanged" && op.side === undefined) {
						steps.push({ targetNodeId: op.id });
						break;
					}
					if (moved.reason !== "unchanged") {
						throw new Error(`${stepLabel}: cannot move "${op.id}" under "${op.newParentId}" (${moved.reason}).`);
					}
				} else {
					current = moved.document;
				}
				if (op.side !== undefined) {
					const nextRoot = mapTreeNodes(current.root, (n) => (n.id === op.id ? { ...n, side: op.side } : n));
					current = { ...current, root: nextRoot };
				}
				steps.push({ targetNodeId: op.id });
				break;
			}

			case "reorderNode": {
				if ((op.index === undefined) === (op.delta === undefined))
					throw new Error(`${stepLabel}: supply exactly one of delta (-1 | 1) or index.`);
				if (op.id === current.root.id) {
					throw new Error(`${stepLabel}: cannot reorder root node.`);
				}
				const located = findParent(current.root, op.id);
				if (!located) {
					throw new Error(`${stepLabel}: unknown node "${op.id}".`);
				}
				if (op.index !== undefined) {
					const clamped = Math.max(0, Math.min(located.parent.children.length - 1, Math.trunc(op.index)));
					if (clamped !== located.index) {
						const nextRoot = mapTreeNodes(current.root, (n) => {
							if (n.id !== located.parent.id) return n;
							const copy = [...n.children];
							const [moving] = copy.splice(located.index, 1);
							copy.splice(clamped, 0, moving!);
							return { ...n, children: copy };
						});
						current = { ...current, root: nextRoot };
					}
				} else if (op.delta === -1 || op.delta === 1) {
					const reordered = reorderSibling(current, op.id, op.delta);
					if (!reordered) {
						throw new Error(`${stepLabel}: node "${op.id}" is already at the sibling boundary.`);
					}
					current = reordered.document;
				} else {
					throw new Error(`${stepLabel}: supply either delta (-1 | 1) or index.`);
				}
				steps.push({ targetNodeId: op.id });
				break;
			}

			case "promoteNode": {
				const promoted = promoteNode(current, op.id);
				if (!promoted.ok) {
					throw new Error(`${stepLabel}: cannot promote "${op.id}" (${promoted.reason}).`);
				}
				current = promoted.document;
				steps.push({ targetNodeId: op.id });
				break;
			}

			case "deleteNode": {
				if (op.id === current.root.id) {
					throw new Error(`${stepLabel}: cannot delete the root node.`);
				}
				const located = findParent(current.root, op.id);
				if (!located) {
					throw new Error(`${stepLabel}: unknown node "${op.id}".`);
				}
				const target = located.parent.children[located.index]!;
				const mode = op.mode ?? "subtree";
				if (mode === "reparentChildren") {
					const promotedChildren = target.children.map((child) => {
						const cloned = cloneMindmapNode(child);
						if (located.parent.id === current.root.id && current.layout === "horizontal-tree" && !cloned.side) {
							return target.side ? { ...cloned, side: target.side } : cloned;
						}
						return cloned;
					});
					const nextRoot = mapTreeNodes(current.root, (n) => {
						if (n.id !== located.parent.id) return n;
						const nextChildren = [...n.children];
						nextChildren.splice(located.index, 1, ...promotedChildren);
						return { ...n, children: nextChildren };
					});
					const nextLinks = current.links.filter((l) => l.from !== op.id && l.to !== op.id);

					const reserved = allReservedIds(current, [op.id]);
					current = { ...current, root: nextRoot, links: nextLinks, reservedIds: reserved };
					steps.push({ removedNodeId: op.id, targetNodeId: located.parent.id });
				} else {
					const subtreeIds = collectNodeIds(target);
					const nextRoot = mapTreeNodes(current.root, (n) => {
						if (n.id !== located.parent.id) return n;
						return { ...n, children: n.children.filter((c) => c.id !== op.id) };
					});
					const nextLinks = current.links.filter((l) => !subtreeIds.has(l.from) && !subtreeIds.has(l.to));

					const reserved = allReservedIds(current, subtreeIds);
					current = { ...current, root: nextRoot, links: nextLinks, reservedIds: reserved };

					steps.push({ removedNodeId: op.id, targetNodeId: located.parent.id });
				}
				break;
			}

			case "upsertLink": {
				if (op.from === op.to) {
					throw new Error(`${stepLabel}: cannot link node "${op.from}" to itself.`);
				}
				if (!findNode(current.root, op.from)) {
					throw new Error(`${stepLabel}: unknown source node "${op.from}".`);
				}
				if (!findNode(current.root, op.to)) {
					throw new Error(`${stepLabel}: unknown target node "${op.to}".`);
				}
				if (op.label?.includes("\0")) {
					throw new Error(`${stepLabel}: cross-reference label cannot contain NUL bytes.`);
				}
				const existingIdx = current.links.findIndex((l) => l.from === op.from && l.to === op.to);
				const nextLinks = [...current.links];
				const resolvedLabel =
					op.label === undefined
						? existingIdx >= 0
							? nextLinks[existingIdx]!.label
							: undefined
						: op.label === null
							? undefined
							: op.label;
				const linkRecord: MindmapLink = {
					from: op.from,
					to: op.to,
					...(resolvedLabel !== undefined ? { label: resolvedLabel } : {}),
					...(nextLinks[existingIdx]?.labelQuote ? { labelQuote: nextLinks[existingIdx].labelQuote } : {}),
				};
				if (existingIdx >= 0) {
					nextLinks[existingIdx] = linkRecord;
				} else {
					nextLinks.push(linkRecord);
				}
				current = { ...current, links: nextLinks };

				steps.push({ targetNodeId: op.to });
				break;
			}

			case "removeLink": {
				const exists = current.links.some((l) => l.from === op.from && l.to === op.to);
				if (!exists) {
					throw new Error(`${stepLabel}: cross-reference "${op.from}" -> "${op.to}" does not exist.`);
				}
				current = {
					...current,
					links: current.links.filter((l) => !(l.from === op.from && l.to === op.to)),
				};

				steps.push({ targetNodeId: op.from });
				break;
			}

			case "setLayout": {
				if (!MINDMAP_LAYOUTS.includes(op.layout)) {
					throw new Error(`${stepLabel}: unsupported layout "${String(op.layout)}".`);
				}
				let nextDoc: MindmapDocument = { ...current, layout: op.layout };
				if (op.resetPositions === true) {
					const cleared = resetNodePositions(nextDoc);
					if (cleared) nextDoc = cleared.document;
				}
				current = nextDoc;
				steps.push({ targetNodeId: current.root.id });
				break;
			}
			default:
				throw new Error(`${stepLabel}: unknown operation.`);
		}
	}

	const problems = validateMindmapDocument(current);
	if (problems.length > 0) {
		throw new Error(problems[0]!.message);
	}
	const yaml = serializeMindmapYaml(current);
	if (new TextEncoder().encode(yaml).byteLength > MINDMAP_MAX_BYTES) {
		throw new Error(`Mind map exceeds the ${MINDMAP_MAX_BYTES}-byte size limit.`);
	}

	const reopened = parseMindmapYaml(yaml);
	if (!reopened.ok)
		throw new Error(reopened.diagnostics[0]?.message ?? "Mind map could not be reopened after the edit.");
	const persisted = reopened.document;
	const mapped = persistedNodeIds(current, persisted);
	const remap = (id: string) => mapped.get(id) ?? id;
	const endpoints = <T extends { readonly from: string; readonly to: string }>(link: T): T => ({
		...link,
		from: remap(link.from),
		to: remap(link.to),
	});

	// Diff while node identities are still stable. Only then translate IDs for consumers on the new revision.
	const diff = diffMindmapDocuments(sourceDoc, current);
	return {
		document: current,
		persistedDocument: persisted,
		yaml,
		createdIds: createdIds.filter((id) => mapped.has(id)).map(remap),
		touchedNodeIds: [...new Set([...diff.addedNodeIds, ...diff.updatedNodeIds, ...diff.movedNodeIds])].map(remap),
		removedNodeIds: diff.deletedNodes.map((node) => node.id),
		touchedLinks: [
			...[...diff.addedLinks, ...diff.updatedLinks].map(({ from, to }) => ({ from: remap(from), to: remap(to) })),
			...diff.removedLinks,
		],
		idRemaps: [...mapped].filter(([from, to]) => from !== to).map(([from, to]) => ({ from, to })),
		diff: {
			...diff,
			addedNodeIds: diff.addedNodeIds.map(remap),
			updatedNodeIds: diff.updatedNodeIds.map(remap),
			movedNodeIds: diff.movedNodeIds.map(remap),
			deletedNodes: diff.deletedNodes.map((node) => ({
				...node,
				parentId: node.parentId === null ? null : (mapped.get(node.parentId) ?? null),
			})),
			addedLinks: diff.addedLinks.map(endpoints),
			updatedLinks: diff.updatedLinks.map(endpoints),
			removedLinks: diff.removedLinks,
		},
		steps,
	};
}

/** Align editor IDs with IDs assigned by reopening the *same* serialised tree. Never
 * use positional alignment between independent revisions or different documents. */
export function persistedNodeIds(local: MindmapDocument, persisted: MindmapDocument): ReadonlyMap<string, string> {
	const mapped = new Map<string, string>();
	const align = (a: MindmapNode, b: MindmapNode) => {
		if (
			a.children.length !== b.children.length ||
			a.text !== b.text ||
			a.side !== b.side ||
			a.image !== b.image ||
			a.collapsed !== b.collapsed ||
			a.position?.x !== b.position?.x ||
			a.position?.y !== b.position?.y ||
			(a.sourceExplicitId && (!b.sourceExplicitId || b.id !== a.id))
		)
			throw new Error(
				"This edit cannot round-trip the mind map without changing node data or an explicit ID; inspect the source in Files.",
			);
		mapped.set(a.id, b.id);
		a.children.forEach((child, i) => void align(child, b.children[i]!));
	};
	align(local.root, persisted.root);
	if (
		persisted.layout !== local.layout ||
		persisted.links.length !== local.links.length ||
		local.links.some((link, i) => {
			const saved = persisted.links[i]!;
			return (
				mapped.get(link.from) !== saved.from ||
				mapped.get(link.to) !== saved.to ||
				(link.label ?? "") !== (saved.label ?? "")
			);
		})
	)
		throw new Error("This edit cannot round-trip layout or cross-references; inspect the source in Files.");
	return mapped;
}

interface IndexedNode {
	readonly node: MindmapNode;
	readonly parentId: string | null;
	readonly siblingIndex: number;
}

function indexTree(root: MindmapNode): Map<string, IndexedNode> {
	const out = new Map<string, IndexedNode>();
	const stack: IndexedNode[] = [{ node: root, parentId: null, siblingIndex: 0 }];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		out.set(cur.node.id, cur);
		for (let i = cur.node.children.length - 1; i >= 0; i -= 1) {
			stack.push({
				node: cur.node.children[i]!,
				parentId: cur.node.id,
				siblingIndex: i,
			});
		}
	}
	return out;
}

function samePos(a: MindmapPosition | undefined, b: MindmapPosition | undefined): boolean {
	if (a === undefined && b === undefined) return true;
	if (!a || !b) return false;
	return a.x === b.x && a.y === b.y;
}

/**
 * Compute a deterministic structural diff between `prev` and `next` for truthful modification tracking.
 */
export function diffMindmapDocuments(prev: MindmapDocument | null, next: MindmapDocument): MindmapDiff {
	if (!prev) {
		const nextIdx = indexTree(next.root);
		return {
			addedNodeIds: [...nextIdx.keys()],
			updatedNodeIds: [],
			movedNodeIds: [],
			deletedNodes: [],
			addedLinks: [...next.links],
			updatedLinks: [],
			removedLinks: [],
			summary: `Loaded mind map (${nextIdx.size} nodes)`,
		};
	}

	const prevNodes = indexTree(prev.root);
	const nextNodes = indexTree(next.root);

	const addedNodeIds: string[] = [];
	const updatedNodeIds: string[] = [];
	const movedNodeIds: string[] = [];
	const deletedNodes: DeletedNodeSummary[] = [];

	// Check surviving relative sibling order per parent so pure additions/deletions don't mark every sibling as moved.
	const reorderedIds = new Set<string>();
	for (const [parentId, nextParentEntry] of nextNodes) {
		const prevParentEntry = prevNodes.get(parentId);
		if (!prevParentEntry) continue;
		const prevCommon = prevParentEntry.node.children
			.map((c) => c.id)
			.filter((id) => nextNodes.get(id)?.parentId === parentId);
		const nextCommon = nextParentEntry.node.children
			.map((c) => c.id)
			.filter((id) => prevNodes.get(id)?.parentId === parentId);
		if (prevCommon.length === nextCommon.length) {
			for (let i = 0; i < nextCommon.length; i += 1) {
				if (prevCommon[i] !== nextCommon[i]) {
					reorderedIds.add(nextCommon[i]!);
				}
			}
		}
	}

	for (const [id, nextEntry] of nextNodes) {
		const prevEntry = prevNodes.get(id);
		if (!prevEntry) {
			addedNodeIds.push(id);
			continue;
		}
		if (prevEntry.parentId !== nextEntry.parentId || reorderedIds.has(id)) {
			movedNodeIds.push(id);
		}
		const a = prevEntry.node;
		const b = nextEntry.node;
		const contentChanged =
			a.text !== b.text ||
			(a.image ?? undefined) !== (b.image ?? undefined) ||
			a.collapsed !== b.collapsed ||
			!samePos(a.position, b.position) ||
			(prevEntry.parentId === nextEntry.parentId && (a.side ?? undefined) !== (b.side ?? undefined));
		if (contentChanged) {
			updatedNodeIds.push(id);
		}
	}

	for (const [id, prevEntry] of prevNodes) {
		if (!nextNodes.has(id)) {
			deletedNodes.push({
				id,
				title: describeNodeTitle(prevEntry.node),
				parentId: prevEntry.parentId,
			});
		}
	}

	const prevLinks = new Map<string, MindmapLink>();
	for (const link of prev.links) {
		prevLinks.set(JSON.stringify([link.from, link.to]), link);
	}
	const nextLinks = new Map<string, MindmapLink>();
	for (const link of next.links) {
		nextLinks.set(JSON.stringify([link.from, link.to]), link);
	}

	const addedLinks: MindmapLink[] = [];
	const updatedLinks: MindmapLink[] = [];
	const removedLinks: { readonly from: string; readonly to: string }[] = [];

	for (const [k, nextLink] of nextLinks) {
		const prevLink = prevLinks.get(k);
		if (!prevLink) {
			addedLinks.push(nextLink);
		} else if ((prevLink.label ?? undefined) !== (nextLink.label ?? undefined)) {
			updatedLinks.push(nextLink);
		}
	}
	for (const [k, prevLink] of prevLinks) {
		if (!nextLinks.has(k)) {
			removedLinks.push({ from: prevLink.from, to: prevLink.to });
		}
	}

	const layoutChanged = prev.layout !== next.layout ? { from: prev.layout, to: next.layout } : undefined;

	const parts: string[] = [];
	if (addedNodeIds.length > 0) {
		parts.push(`added ${addedNodeIds.length} ${addedNodeIds.length === 1 ? "node" : "nodes"}`);
	}
	if (updatedNodeIds.length > 0) {
		parts.push(`edited ${updatedNodeIds.length} ${updatedNodeIds.length === 1 ? "node" : "nodes"}`);
	}
	if (movedNodeIds.length > 0) {
		parts.push(`moved ${movedNodeIds.length} ${movedNodeIds.length === 1 ? "node" : "nodes"}`);
	}
	if (deletedNodes.length > 0) {
		parts.push(`deleted ${deletedNodes.length} ${deletedNodes.length === 1 ? "node" : "nodes"}`);
	}
	const linkChanges = addedLinks.length + updatedLinks.length + removedLinks.length;
	if (linkChanges > 0) {
		parts.push(`updated ${linkChanges} ${linkChanges === 1 ? "link" : "links"}`);
	}
	if (layoutChanged) {
		parts.push(`switched layout to ${layoutChanged.to}`);
	}
	const summary =
		parts.length > 0
			? `${parts[0]![0]!.toUpperCase()}${parts[0]!.slice(1)}${parts.length > 1 ? `, ${parts.slice(1).join(", ")}` : ""}`
			: "Saved mind map";

	return {
		addedNodeIds,
		updatedNodeIds,
		movedNodeIds,
		deletedNodes,
		addedLinks,
		updatedLinks,
		removedLinks,
		...(layoutChanged ? { layoutChanged } : {}),
		summary,
	};
}
