import {
	MINDMAP_MAX_COORD,
	type MindmapDocument,
	type MindmapLayout,
	type MindmapLink,
	type MindmapNode,
	type MindmapPosition,
	type MindmapSide,
} from "./yaml-codec.ts";

export interface MindmapHistoryEntry {
	readonly document: MindmapDocument;
	readonly label: string;
}

export interface MindmapHistory {
	readonly undoStack: readonly MindmapHistoryEntry[];
	readonly redoStack: readonly MindmapHistoryEntry[];
}

export const EMPTY_MINDMAP_HISTORY: MindmapHistory = {
	undoStack: [],
	redoStack: [],
};

export const MAX_MINDMAP_HISTORY = 100;

export function cloneMindmapNode(node: MindmapNode): MindmapNode {
	return {
		id: node.id,
		text: node.text,
		children: node.children.map(cloneMindmapNode),
		...(node.side ? { side: node.side } : {}),
		...(node.collapsed !== undefined ? { collapsed: node.collapsed } : {}),
		...(node.image !== undefined ? { image: node.image } : {}),
		...(node.position ? { position: { x: node.position.x, y: node.position.y } } : {}),
		...(node.textQuote ? { textQuote: node.textQuote } : {}),
		...(node.textKey ? { textKey: node.textKey } : {}),
		...(node.explicitEmptyChildren ? { explicitEmptyChildren: true } : {}),
		...(node.sourceExplicitId ? { sourceExplicitId: true } : {}),
		instanceToken: node.instanceToken ?? Symbol(node.id),
	};
}

export function allReservedIds(doc: MindmapDocument, extra?: Iterable<string>): Set<string> {
	const reserved = collectNodeIds(doc.root);
	if (doc.reservedIds) {
		for (const id of doc.reservedIds) reserved.add(id);
	}
	if (extra) {
		for (const id of extra) reserved.add(id);
	}
	return reserved;
}

export function cloneMindmapDocument(doc: MindmapDocument): MindmapDocument {
	return {
		version: 1,
		layout: doc.layout,
		root: cloneMindmapNode(doc.root),
		links: doc.links.map((link) => ({ ...link })),
		...(doc.format ? { format: { ...doc.format } } : {}),
		reservedIds: allReservedIds(doc),
	};
}

export function recordHistory(history: MindmapHistory, previous: MindmapDocument, label: string): MindmapHistory {
	const nextUndo = [...history.undoStack, { document: cloneMindmapDocument(previous), label }];
	return {
		undoStack:
			nextUndo.length > MAX_MINDMAP_HISTORY ? nextUndo.slice(nextUndo.length - MAX_MINDMAP_HISTORY) : nextUndo,
		redoStack: [],
	};
}

export function undoHistory(
	history: MindmapHistory,
	current: MindmapDocument,
): { readonly history: MindmapHistory; readonly restored: MindmapDocument | null; readonly label: string | null } {
	if (history.undoStack.length === 0) {
		return { history, restored: null, label: null };
	}
	const entry = history.undoStack[history.undoStack.length - 1]!;
	const cloned = cloneMindmapDocument(entry.document);
	return {
		history: {
			undoStack: history.undoStack.slice(0, -1),
			redoStack: [...history.redoStack, { document: cloneMindmapDocument(current), label: entry.label }],
		},
		restored: {
			...cloned,
			reservedIds: allReservedIds(cloned, allReservedIds(current)),
		},
		label: entry.label,
	};
}

export function redoHistory(
	history: MindmapHistory,
	current: MindmapDocument,
): { readonly history: MindmapHistory; readonly restored: MindmapDocument | null; readonly label: string | null } {
	if (history.redoStack.length === 0) {
		return { history, restored: null, label: null };
	}
	const entry = history.redoStack[history.redoStack.length - 1]!;
	const cloned = cloneMindmapDocument(entry.document);
	return {
		history: {
			undoStack: [...history.undoStack, { document: cloneMindmapDocument(current), label: entry.label }],
			redoStack: history.redoStack.slice(0, -1),
		},
		restored: {
			...cloned,
			reservedIds: allReservedIds(cloned, allReservedIds(current)),
		},
		label: entry.label,
	};
}

export function describeNodeTitle(node: MindmapNode | undefined): string {
	const firstLine = (node?.text ?? "").split(/\r?\n/)[0]?.trim() ?? "";
	if (!firstLine) return "node";
	return firstLine.length > 40 ? `${firstLine.slice(0, 39)}…` : firstLine;
}

export function findNode(root: MindmapNode, id: string): MindmapNode | undefined {
	if (root.id === id) return root;
	for (const child of root.children) {
		const found = findNode(child, id);
		if (found) return found;
	}
	return undefined;
}

export function findParent(
	root: MindmapNode,
	childId: string,
): { readonly parent: MindmapNode; readonly index: number } | undefined {
	const idx = root.children.findIndex((c) => c.id === childId);
	if (idx >= 0) return { parent: root, index: idx };
	for (const child of root.children) {
		const found = findParent(child, childId);
		if (found) return found;
	}
	return undefined;
}

export function collectNodeIds(node: MindmapNode, out = new Set<string>()): Set<string> {
	out.add(node.id);
	for (const child of node.children) {
		collectNodeIds(child, out);
	}
	return out;
}

export function isDescendantOrSelf(node: MindmapNode, candidateId: string): boolean {
	if (node.id === candidateId) return true;
	for (const child of node.children) {
		if (isDescendantOrSelf(child, candidateId)) return true;
	}
	return false;
}

export interface FlattenedNodeEntry {
	readonly node: MindmapNode;
	readonly depth: number;
	readonly parentId: string | null;
}

export function flattenAllNodes(
	node: MindmapNode,
	depth = 0,
	parentId: string | null = null,
	out: FlattenedNodeEntry[] = [],
): readonly FlattenedNodeEntry[] {
	out.push({ node, depth, parentId });
	for (const child of node.children) {
		flattenAllNodes(child, depth + 1, node.id, out);
	}
	return out;
}

export function createUniqueNodeId(doc: MindmapDocument, prefix = "node", extraReserved?: Iterable<string>): string {
	const reserved = allReservedIds(doc, extraReserved);
	let index = Math.max(1, reserved.size);
	while (reserved.has(`${prefix}-${index}`)) {
		index += 1;
	}
	return `${prefix}-${index}`;
}

/** Keep IDs already written to disk, including in an older undo/redo snapshot of the same node. */
export function preserveCommittedIds(
	doc: MindmapDocument,
	committed: Pick<ReadonlySet<symbol>, "has">,
): MindmapDocument {
	const root = mapTree(doc.root, (node) =>
		node.instanceToken && committed.has(node.instanceToken) && !node.sourceExplicitId
			? { ...node, sourceExplicitId: true }
			: node,
	);
	return root === doc.root ? doc : { ...doc, root };
}

/** A read-only view projection never enters history or the save queue. */
export function previewMindmap(
	doc: MindmapDocument,
	layout: MindmapLayout | undefined,
	branches: ReadonlyMap<string, boolean>,
): MindmapDocument {
	const root = branches.size
		? mapTree(doc.root, (node) => {
				const collapsed = branches.get(node.id);
				return collapsed === undefined ? node : { ...node, collapsed };
			})
		: doc.root;
	return root === doc.root && !layout ? doc : { ...doc, root, layout: layout ?? doc.layout };
}

function mapTree(node: MindmapNode, fn: (current: MindmapNode) => MindmapNode): MindmapNode {
	const updatedChildren = node.children.map((child) => mapTree(child, fn));
	const withChildren = updatedChildren.every((c, i) => c === node.children[i])
		? node
		: { ...node, children: updatedChildren };
	return fn(withChildren);
}

function balancedRootChildSide(root: MindmapNode): MindmapSide {
	let left = 0;
	let right = 0;
	for (let i = 0; i < root.children.length; i += 1) {
		const side = root.children[i]!.side ?? (i % 2 === 0 ? "right" : "left");
		if (side === "left") left += 1;
		else right += 1;
	}
	return left < right ? "left" : "right";
}

export function addChildNode(
	doc: MindmapDocument,
	parentId: string,
	text = "New node",
	extraReserved?: Iterable<string>,
): { readonly document: MindmapDocument; readonly createdId: string; readonly label: string } | null {
	const parent = findNode(doc.root, parentId);
	if (!parent) return null;

	const reserved = allReservedIds(doc, extraReserved);
	const newId = createUniqueNodeId(doc, "node", reserved);
	reserved.add(newId);
	const side: MindmapSide | undefined =
		parentId === doc.root.id && doc.layout === "horizontal-tree" ? balancedRootChildSide(doc.root) : undefined;

	const child: MindmapNode = {
		id: newId,
		text,
		children: [],
		...(side ? { side } : {}),
		instanceToken: Symbol(newId),
	};

	const nextRoot = mapTree(doc.root, (n) => {
		if (n.id !== parentId) return n;
		if (n.collapsed === true) {
			const { collapsed: _collapsed, ...rest } = n;
			return {
				...rest,
				children: [...n.children, child],
			};
		}
		return {
			...n,
			children: [...n.children, child],
		};
	});

	return {
		document: { ...doc, root: nextRoot, reservedIds: reserved },
		createdId: newId,
		label: "Added child node",
	};
}

export function addSiblingNode(
	doc: MindmapDocument,
	siblingId: string,
	text = "New node",
	extraReserved?: Iterable<string>,
): { readonly document: MindmapDocument; readonly createdId: string; readonly label: string } | null {
	if (siblingId === doc.root.id) return null;
	const located = findParent(doc.root, siblingId);
	if (!located) return null;

	const sibling = located.parent.children[located.index]!;
	const reserved = allReservedIds(doc, extraReserved);
	const newId = createUniqueNodeId(doc, "node", reserved);
	reserved.add(newId);
	const side: MindmapSide | undefined = located.parent.id === doc.root.id && sibling.side ? sibling.side : undefined;

	const created: MindmapNode = {
		id: newId,
		text,
		children: [],
		...(side ? { side } : {}),
		instanceToken: Symbol(newId),
	};

	const nextRoot = mapTree(doc.root, (n) => {
		if (n.id !== located.parent.id) return n;
		const nextChildren = [...n.children];
		nextChildren.splice(located.index + 1, 0, created);
		return { ...n, children: nextChildren };
	});

	return {
		document: { ...doc, root: nextRoot, reservedIds: reserved },
		createdId: newId,
		label: "Added sibling node",
	};
}

export function updateNodeText(
	doc: MindmapDocument,
	nodeId: string,
	rawText: string,
): { readonly document: MindmapDocument; readonly label: string } | null {
	const existing = findNode(doc.root, nodeId);
	if (!existing) return null;
	// Preserve untouched empty (`title: ""`) or whitespace-only labels when committed without typing.
	if (existing.text === rawText) return null;
	const normalized = rawText.trim() ? rawText : "Node";
	if (existing.text === normalized) return null;

	const nextRoot = mapTree(doc.root, (n) => (n.id === nodeId ? { ...n, text: normalized } : n));
	return {
		document: { ...doc, root: nextRoot, reservedIds: allReservedIds(doc) },
		label: `Edited “${describeNodeTitle(existing)}”`,
	};
}

export function toggleNodeCollapsed(
	doc: MindmapDocument,
	nodeId: string,
): { readonly document: MindmapDocument; readonly label: string } | null {
	if (nodeId === doc.root.id) return null;
	const existing = findNode(doc.root, nodeId);
	if (!existing || existing.children.length === 0) return null;
	const nextCollapsed = !existing.collapsed;

	const nextRoot = mapTree(doc.root, (n) => {
		if (n.id !== nodeId) return n;
		const { collapsed: _prev, ...rest } = n;
		return nextCollapsed ? { ...rest, collapsed: true } : rest;
	});

	return {
		document: { ...doc, root: nextRoot },
		label: `${nextCollapsed ? "Collapsed" : "Expanded"} “${describeNodeTitle(existing)}”`,
	};
}

export function deleteNode(
	doc: MindmapDocument,
	nodeId: string,
): { readonly document: MindmapDocument; readonly nextSelectedId: string; readonly label: string } | null {
	if (nodeId === doc.root.id) return null;
	const located = findParent(doc.root, nodeId);
	if (!located) return null;

	const target = located.parent.children[located.index]!;
	const removedIds = collectNodeIds(target);

	const siblings = located.parent.children;
	const nextSelectedId = siblings[located.index + 1]?.id ?? siblings[located.index - 1]?.id ?? located.parent.id;

	const nextRoot = mapTree(doc.root, (n) => {
		if (n.id !== located.parent.id) return n;
		return {
			...n,
			children: n.children.filter((c) => c.id !== nodeId),
		};
	});

	const nextLinks = doc.links.filter((link) => !removedIds.has(link.from) && !removedIds.has(link.to));

	const reserved = allReservedIds(doc, removedIds);
	return {
		document: {
			...doc,
			root: nextRoot,
			links: nextLinks,
			reservedIds: reserved,
		},
		nextSelectedId,
		label: `Deleted “${describeNodeTitle(target)}”`,
	};
}

export type ReparentResult =
	| {
			readonly ok: true;
			readonly document: MindmapDocument;
			readonly label: string;
	  }
	| {
			readonly ok: false;
			readonly reason: "root" | "same" | "not_found" | "cycle" | "unchanged";
	  };

function stripPositionAndSide(node: MindmapNode, keepSide?: MindmapSide): MindmapNode {
	const { position: _pos, side: _side, ...rest } = node;
	return keepSide ? { ...rest, side: keepSide } : rest;
}

/**
 * Reparent `nodeId` under `newParentId` (optionally at `insertIndex`).
 * Refuses moving root, self-parenting, and reparenting under any descendant (`reason: "cycle"`).
 */
export function reparentNode(
	doc: MindmapDocument,
	nodeId: string,
	newParentId: string,
	insertIndex?: number,
): ReparentResult {
	if (nodeId === doc.root.id) return { ok: false, reason: "root" };
	if (nodeId === newParentId) return { ok: false, reason: "same" };

	const moving = findNode(doc.root, nodeId);
	const targetParent = findNode(doc.root, newParentId);
	if (!moving || !targetParent) return { ok: false, reason: "not_found" };

	if (isDescendantOrSelf(moving, newParentId)) {
		return { ok: false, reason: "cycle" };
	}

	const currentLoc = findParent(doc.root, nodeId);
	if (!currentLoc) return { ok: false, reason: "not_found" };
	if (currentLoc.parent.id === newParentId && insertIndex === undefined) {
		return { ok: false, reason: "unchanged" };
	}

	const rootWithoutMoving = mapTree(doc.root, (n) => {
		if (n.id !== currentLoc.parent.id) return n;
		return { ...n, children: n.children.filter((c) => c.id !== nodeId) };
	});

	const updatedParent = findNode(rootWithoutMoving, newParentId)!;
	const assignedSide: MindmapSide | undefined =
		newParentId === doc.root.id && doc.layout === "horizontal-tree"
			? (moving.side ?? balancedRootChildSide(rootWithoutMoving))
			: undefined;

	const cleanedMoving = stripPositionAndSide(cloneMindmapNode(moving), assignedSide);

	const nextRoot = mapTree(rootWithoutMoving, (n) => {
		if (n.id !== newParentId) return n;
		const nextChildren = [...n.children];
		const clamped =
			insertIndex === undefined ? nextChildren.length : Math.max(0, Math.min(nextChildren.length, insertIndex));
		nextChildren.splice(clamped, 0, cleanedMoving);
		if (n.collapsed === true) {
			const { collapsed: _collapsed, ...rest } = n;
			return { ...rest, children: nextChildren };
		}
		return { ...n, children: nextChildren };
	});

	return {
		ok: true,
		document: { ...doc, root: nextRoot },
		label: `Moved “${describeNodeTitle(moving)}” under “${describeNodeTitle(updatedParent)}”`,
	};
}

export function promoteNode(doc: MindmapDocument, nodeId: string): ReparentResult {
	if (nodeId === doc.root.id) return { ok: false, reason: "root" };
	const parentLoc = findParent(doc.root, nodeId);
	if (!parentLoc || parentLoc.parent.id === doc.root.id) {
		return { ok: false, reason: "unchanged" };
	}
	const grandLoc = findParent(doc.root, parentLoc.parent.id);
	if (!grandLoc) return { ok: false, reason: "unchanged" };
	return reparentNode(doc, nodeId, grandLoc.parent.id, grandLoc.index + 1);
}

export function reorderSibling(
	doc: MindmapDocument,
	nodeId: string,
	delta: -1 | 1,
): { readonly document: MindmapDocument; readonly label: string } | null {
	if (nodeId === doc.root.id) return null;
	const located = findParent(doc.root, nodeId);
	if (!located) return null;
	const nextIndex = located.index + delta;
	if (nextIndex < 0 || nextIndex >= located.parent.children.length) return null;

	const moving = located.parent.children[located.index]!;
	const nextRoot = mapTree(doc.root, (n) => {
		if (n.id !== located.parent.id) return n;
		const copy = [...n.children];
		const [item] = copy.splice(located.index, 1);
		copy.splice(nextIndex, 0, item!);
		return { ...n, children: copy };
	});

	return {
		document: { ...doc, root: nextRoot },
		label: `Reordered “${describeNodeTitle(moving)}”`,
	};
}

export function validReparentTargets(doc: MindmapDocument, nodeId: string): readonly FlattenedNodeEntry[] {
	if (nodeId === doc.root.id) return [];
	const moving = findNode(doc.root, nodeId);
	if (!moving) return [];
	const currentParentId = findParent(doc.root, nodeId)?.parent.id;
	return flattenAllNodes(doc.root).filter(
		(entry) => entry.node.id !== currentParentId && !isDescendantOrSelf(moving, entry.node.id),
	);
}

/** One translation of a visible group. Never flip a branch, reparent, or clamp just part of the selection. */
export function moveNodeGroup(
	doc: MindmapDocument,
	ids: ReadonlySet<string>,
	visible: ReadonlyMap<string, MindmapPosition>,
	delta: MindmapPosition,
) {
	if (ids.size < 2 || (!delta.x && !delta.y)) return null;
	const positions = new Map<string, MindmapPosition>();
	for (const id of ids) {
		const at = visible.get(id);
		if (!at) return null;
		const x = Math.round((at.x + delta.x) * 100) / 100,
			y = Math.round((at.y + delta.y) * 100) / 100;
		if (!Number.isFinite(x) || !Number.isFinite(y) || Math.max(Math.abs(x), Math.abs(y)) > MINDMAP_MAX_COORD)
			return null;
		positions.set(id, { x, y });
	}
	const root = mapTree(doc.root, (node) => {
		const position = positions.get(node.id);
		if (!position) return node;
		positions.delete(node.id);
		return { ...node, position };
	});
	return positions.size ? null : { document: { ...doc, root }, label: `Moved ${ids.size} nodes` };
}

export function moveNodePosition(
	doc: MindmapDocument,
	nodeId: string,
	position: MindmapPosition,
): { readonly document: MindmapDocument; readonly label: string } | null {
	const existing = findNode(doc.root, nodeId);
	if (!existing) return null;

	const parentLoc = findParent(doc.root, nodeId);
	// In horizontal-tree, dragging a top-level branch across x=0 flips its left/right side cleanly.
	if (doc.layout === "horizontal-tree" && parentLoc?.parent.id === doc.root.id) {
		const currentSide: MindmapSide = existing.side ?? (parentLoc.index % 2 === 0 ? "right" : "left");
		const nextSide: MindmapSide = position.x < 0 ? "left" : "right";
		if (currentSide !== nextSide && !existing.position) {
			const nextRoot = mapTree(doc.root, (n) => {
				if (n.id !== nodeId) return n;
				const { position: _pos, ...rest } = n;
				return { ...rest, side: nextSide };
			});
			return {
				document: { ...doc, root: nextRoot },
				label: `Moved “${describeNodeTitle(existing)}” to ${nextSide} branch`,
			};
		}
	}

	const clampedX = Math.max(-MINDMAP_MAX_COORD, Math.min(MINDMAP_MAX_COORD, position.x));
	const clampedY = Math.max(-MINDMAP_MAX_COORD, Math.min(MINDMAP_MAX_COORD, position.y));
	const rounded: MindmapPosition = {
		x: Math.round(clampedX * 100) / 100,
		y: Math.round(clampedY * 100) / 100,
	};
	const nextRoot = mapTree(doc.root, (n) => (n.id === nodeId ? { ...n, position: rounded } : n));
	return {
		document: { ...doc, root: nextRoot },
		label: `Moved “${describeNodeTitle(existing)}”`,
	};
}

function clearPositionsRecursive(node: MindmapNode): { readonly node: MindmapNode; readonly changed: boolean } {
	let changed = node.position !== undefined;
	const nextChildren = node.children.map((child) => {
		const res = clearPositionsRecursive(child);
		if (res.changed) changed = true;
		return res.node;
	});
	if (!changed) return { node, changed: false };
	const { position: _pos, ...rest } = node;
	return { node: { ...rest, children: nextChildren }, changed: true };
}

export function resetNodePositions(
	doc: MindmapDocument,
): { readonly document: MindmapDocument; readonly label: string } | null {
	const cleared = clearPositionsRecursive(doc.root);
	if (!cleared.changed) return null;
	return {
		document: { ...doc, root: cleared.node },
		label: "Reset manual positions",
	};
}

export function switchMindmapLayout(
	doc: MindmapDocument,
	layout: MindmapLayout,
): { readonly document: MindmapDocument; readonly label: string } | null {
	if (doc.layout === layout) return null;
	return {
		document: {
			...doc,
			layout,
		},
		label: `Changed layout to ${layout}`,
	};
}

export interface MindmapClipboardPayload {
	readonly root: MindmapNode;
	readonly subtreeIds: ReadonlySet<string>;
	readonly links: readonly MindmapLink[];
	readonly preserveExternalOnce: boolean;
	readonly externalEndpointTokens: ReadonlyMap<string, symbol | undefined>;
	readonly allReferencedIds: ReadonlySet<string>;
}

export function captureSubtreeClipboard(
	doc: MindmapDocument,
	nodeId: string,
	preserveExternalOnce = false,
): MindmapClipboardPayload | null {
	const target = findNode(doc.root, nodeId);
	if (!target) return null;
	const subtreeIds = collectNodeIds(target);
	const links = doc.links
		.filter((link) => {
			const fromInside = subtreeIds.has(link.from);
			const toInside = subtreeIds.has(link.to);
			if (fromInside && toInside) return true;
			return preserveExternalOnce && (fromInside || toInside);
		})
		.map((link) => ({ ...link }));

	const allReferencedIds = new Set<string>(subtreeIds);
	const externalEndpointTokens = new Map<string, symbol | undefined>();
	for (const link of links) {
		allReferencedIds.add(link.from);
		allReferencedIds.add(link.to);
		if (!subtreeIds.has(link.from)) {
			externalEndpointTokens.set(link.from, findNode(doc.root, link.from)?.instanceToken);
		}
		if (!subtreeIds.has(link.to)) {
			externalEndpointTokens.set(link.to, findNode(doc.root, link.to)?.instanceToken);
		}
	}

	return {
		root: cloneMindmapNode(target),
		subtreeIds,
		links,
		preserveExternalOnce,
		externalEndpointTokens,
		allReferencedIds,
	};
}

export function cloneSubtreeWithFreshIds(
	source: MindmapNode,
	existingIds: Set<string>,
): { readonly cloned: MindmapNode; readonly idMap: ReadonlyMap<string, string> } {
	const idMap = new Map<string, string>();
	let nextIndex = Math.max(1, existingIds.size);
	function nextId(): string {
		while (existingIds.has(`node-${nextIndex}`)) {
			nextIndex += 1;
		}
		const chosen = `node-${nextIndex}`;
		existingIds.add(chosen);
		nextIndex += 1;
		return chosen;
	}
	function cloneRec(n: MindmapNode, isSubtreeRoot: boolean): MindmapNode {
		const id = nextId();
		idMap.set(n.id, id);
		return {
			id,
			text: n.text,
			children: n.children.map((child) => cloneRec(child, false)),
			...(!isSubtreeRoot && n.side ? { side: n.side } : {}),
			...(n.collapsed !== undefined ? { collapsed: n.collapsed } : {}),
			...(n.image !== undefined ? { image: n.image } : {}),
			...(!isSubtreeRoot && n.position ? { position: { x: n.position.x, y: n.position.y } } : {}),
			...(n.textQuote ? { textQuote: n.textQuote } : {}),
			...(n.textKey ? { textKey: n.textKey } : {}),
			...(n.explicitEmptyChildren ? { explicitEmptyChildren: true } : {}),
			...(n.sourceExplicitId ? { sourceExplicitId: true } : {}),
			instanceToken: Symbol(id),
		};
	}
	return { cloned: cloneRec(source, true), idMap };
}

export function pasteSubtree(
	doc: MindmapDocument,
	parentId: string,
	clipboard: MindmapNode | MindmapClipboardPayload,
): {
	readonly document: MindmapDocument;
	readonly pastedId: string;
	readonly label: string;
	readonly nextClipboard?: MindmapClipboardPayload;
} | null {
	const parent = findNode(doc.root, parentId);
	if (!parent) return null;
	const payload: MindmapClipboardPayload =
		"subtreeIds" in clipboard
			? clipboard
			: (() => {
					const ids = collectNodeIds(clipboard);
					return {
						root: clipboard,
						subtreeIds: ids,
						links: [],
						preserveExternalOnce: false,
						externalEndpointTokens: new Map(),
						allReferencedIds: ids,
					};
				})();

	// Capture live pre-paste nodes before allocating fresh IDs, AND reserve all historical/clipboard IDs.
	const prePasteIds = collectNodeIds(doc.root);
	const workingReserved = allReservedIds(doc, payload.allReferencedIds);
	const { cloned: fresh, idMap } = cloneSubtreeWithFreshIds(payload.root, workingReserved);
	const side: MindmapSide | undefined =
		parentId === doc.root.id && doc.layout === "horizontal-tree" ? balancedRootChildSide(doc.root) : undefined;
	const inserted: MindmapNode = side ? { ...fresh, side } : fresh;

	const nextRoot = mapTree(doc.root, (n) => {
		if (n.id !== parentId) return n;
		if (n.collapsed === true) {
			const { collapsed: _collapsed, ...rest } = n;
			return { ...rest, children: [...n.children, inserted] };
		}
		return { ...n, children: [...n.children, inserted] };
	});

	const nextLinks = [...doc.links];
	for (const link of payload.links) {
		const fromInside = payload.subtreeIds.has(link.from);
		const toInside = payload.subtreeIds.has(link.to);
		if (!fromInside && !toInside) continue;
		if ((!fromInside || !toInside) && !payload.preserveExternalOnce) continue;

		if (!fromInside) {
			if (!prePasteIds.has(link.from)) continue;
			const liveFrom = findNode(doc.root, link.from);
			if (!liveFrom) continue;
			if (payload.externalEndpointTokens.has(link.from)) {
				const expectedFromToken = payload.externalEndpointTokens.get(link.from);
				if (expectedFromToken !== undefined && liveFrom.instanceToken !== expectedFromToken) continue;
			}
		}
		if (!toInside) {
			if (!prePasteIds.has(link.to)) continue;
			const liveTo = findNode(doc.root, link.to);
			if (!liveTo) continue;
			if (payload.externalEndpointTokens.has(link.to)) {
				const expectedToToken = payload.externalEndpointTokens.get(link.to);
				if (expectedToToken !== undefined && liveTo.instanceToken !== expectedToToken) continue;
			}
		}

		const mappedFrom = fromInside ? idMap.get(link.from) : link.from;
		const mappedTo = toInside ? idMap.get(link.to) : link.to;
		if (!mappedFrom || !mappedTo || mappedFrom === mappedTo) continue;

		// Deduplicate directed edges only (`A -> B` and `B -> A` may both exist).
		const exists = nextLinks.some((existing) => existing.from === mappedFrom && existing.to === mappedTo);
		if (!exists) {
			nextLinks.push({
				...link,
				from: mappedFrom,
				to: mappedTo,
			});
		}
	}

	return {
		document: { ...doc, root: nextRoot, links: nextLinks, reservedIds: workingReserved },
		pastedId: inserted.id,
		label: `Pasted “${describeNodeTitle(inserted)}”`,
		nextClipboard: payload.preserveExternalOnce ? { ...payload, preserveExternalOnce: false } : payload,
	};
}

export function addCrossLink(
	doc: MindmapDocument,
	fromId: string,
	toId: string,
	label?: string,
): { readonly document: MindmapDocument; readonly label: string } | null {
	if (fromId === toId) return null;
	const fromNode = findNode(doc.root, fromId);
	const toNode = findNode(doc.root, toId);
	if (!fromNode || !toNode) return null;

	const duplicate = doc.links.some((l) => l.from === fromId && l.to === toId);
	if (duplicate) return null;

	const trimmedLabel = label?.trim();
	const newLink: MindmapLink = {
		from: fromId,
		to: toId,
		...(trimmedLabel ? { label: trimmedLabel } : {}),
	};

	return {
		document: {
			...doc,
			links: [...doc.links, newLink],
		},
		label: `Linked “${describeNodeTitle(fromNode)}” to “${describeNodeTitle(toNode)}”`,
	};
}

export function updateCrossLinkLabel(
	doc: MindmapDocument,
	fromId: string,
	toId: string,
	label: string,
): { readonly document: MindmapDocument; readonly label: string } | null {
	const index = doc.links.findIndex((l) => l.from === fromId && l.to === toId);
	if (index < 0) return null;
	const trimmed = label.trim();
	const existing = doc.links[index]!;
	if ((existing.label ?? "") === trimmed) return null;

	const nextLinks = [...doc.links];
	nextLinks[index] = {
		from: existing.from,
		to: existing.to,
		...(trimmed ? { label: trimmed } : {}),
		...(existing.labelQuote ? { labelQuote: existing.labelQuote } : {}),
	};
	return {
		document: { ...doc, links: nextLinks },
		label: "Updated cross-reference label",
	};
}

export function removeCrossLink(
	doc: MindmapDocument,
	fromId: string,
	toId: string,
): { readonly document: MindmapDocument; readonly label: string } | null {
	const nextLinks = doc.links.filter((l) => !(l.from === fromId && l.to === toId));
	if (nextLinks.length === doc.links.length) return null;
	return {
		document: { ...doc, links: nextLinks },
		label: "Removed cross-reference",
	};
}

export function linksForNode(doc: MindmapDocument, nodeId: string): readonly MindmapLink[] {
	return doc.links.filter((l) => l.from === nodeId || l.to === nodeId);
}
