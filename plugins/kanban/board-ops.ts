// Pure revision-bound board IDs, structured outline reads, bounded semantic `change` batch execution,
// and truthful before/after AST modification diffing for `rcarmo.kanban`.

import {
	addCard,
	addLane,
	archiveCard,
	canDeleteLane,
	deleteArchivedCard,
	deleteCard,
	deleteLane,
	type KanbanBoardDocument,
	type KanbanCard,
	type KanbanLane,
	moveCard,
	moveLane,
	normalizeCardTitle,
	normalizeLaneTitle,
	parseKanbanMarkdown,
	renameLane,
	restoreArchivedCard,
	serializeKanbanMarkdown,
	setCardChecked,
	updateCardTitle,
} from "./board-format.ts";
import { type CardInlineToken, tokenizeCardInline } from "./board-links.ts";

export const KANBAN_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_KANBAN_BATCH_OPS = 64;
export const MAX_CARD_TITLE_CHARS = 16_384;
export const MAX_LANE_TITLE_CHARS = 240;
export const MAX_DIFF_ITEMS = 32;
export const MAX_EXCERPT_CHARS = 240;

/** 32-bit FNV-1a hex digest for compact, deterministic revision-bound IDs. */
export function fnv1aHex(input: string): string {
	let hash = 0x811c_9dc5;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x0100_0193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

function revisionPrefix(revision: string): string {
	return revision;
}

export function makeLaneRevisionId(revision: string, laneIndex: number, title: string): string {
	return `lane-${revisionPrefix(revision)}-${laneIndex}-${fnv1aHex(title)}`;
}

export function makeCardRevisionId(
	revision: string,
	laneIndex: number,
	cardIndex: number,
	title: string,
	checkChar: string,
): string {
	return `card-${revisionPrefix(revision)}-${laneIndex}-${cardIndex}-${fnv1aHex(`${checkChar}\0${title}`)}`;
}

export function makeArchiveCardRevisionId(
	revision: string,
	archiveIndex: number,
	title: string,
	checkChar: string,
): string {
	return `arch-${revisionPrefix(revision)}-${archiveIndex}-${fnv1aHex(`${checkChar}\0${title}`)}`;
}

/** Assigns deterministic, revision-bound IDs to every lane, card and archived card in `doc`. */
export function assignRevisionIds(doc: KanbanBoardDocument, revision: string): KanbanBoardDocument {
	return {
		...doc,
		lanes: doc.lanes.map((lane, laneIdx) => ({
			...lane,
			id: makeLaneRevisionId(revision, laneIdx, lane.title),
			cards: lane.cards.map((card, cardIdx) => ({
				...card,
				id: makeCardRevisionId(revision, laneIdx, cardIdx, card.title, card.checkChar),
			})),
		})),
		archive: doc.archive.map((card, archIdx) => ({
			...card,
			id: makeArchiveCardRevisionId(revision, archIdx, card.title, card.checkChar),
		})),
	};
}

export interface BoardLinkRef {
	readonly target: string;
	readonly label: string;
}

function collectTokensLinks(tokens: readonly CardInlineToken[], out: BoardLinkRef[], seen: Set<string>): void {
	for (const tok of tokens) {
		if (tok.kind === "boardLink") {
			const key = `${tok.target}\0${tok.label}`;
			if (!seen.has(key) && out.length < 32 && tok.target.length <= 4096 && tok.label.length <= 1024) {
				seen.add(key);
				out.push({ target: tok.target, label: tok.label });
			}
		} else if (tok.kind === "strong" || tok.kind === "em" || tok.kind === "del") {
			collectTokensLinks(tok.children, out, seen);
		}
	}
}

export function extractCardBoardLinks(title: string): BoardLinkRef[] {
	const out: BoardLinkRef[] = [];
	const seen = new Set<string>();
	for (const line of title.split("\n")) {
		collectTokensLinks(tokenizeCardInline(line), out, seen);
		if (out.length >= 32) break;
	}
	return out;
}

export interface KanbanOutlineCard {
	readonly id: string;
	readonly index: number;
	readonly title: string;
	readonly checked: boolean;
	readonly checkChar: string;
	readonly links: readonly BoardLinkRef[];
}

export interface KanbanOutlineLane {
	readonly id: string;
	readonly index: number;
	readonly title: string;
	readonly cards: readonly KanbanOutlineCard[];
}

export interface KanbanBoardOutline {
	readonly revision: string;
	readonly editable: boolean;
	readonly unsupportedReason?: string | undefined;
	readonly hasPreamble: boolean;
	readonly hasArchiveSection: boolean;
	readonly hasSettingsFooter: boolean;
	readonly lanes: readonly KanbanOutlineLane[];
	readonly archive: readonly KanbanOutlineCard[];
}

export function readKanbanOutline(doc: KanbanBoardDocument, revision: string): KanbanBoardOutline {
	const assigned = assignRevisionIds(doc, revision);
	return {
		revision,
		editable: assigned.editable,
		...(assigned.unsupportedReason !== undefined ? { unsupportedReason: assigned.unsupportedReason } : {}),
		hasPreamble: assigned.preamble.length > 0,
		hasArchiveSection: assigned.hasArchiveSection || assigned.archive.length > 0,
		hasSettingsFooter: assigned.settingsFooter.length > 0,
		lanes: assigned.lanes.map((lane, laneIdx) => ({
			id: lane.id,
			index: laneIdx,
			title: lane.title,
			cards: lane.cards.map((card, cardIdx) => ({
				id: card.id,
				index: cardIdx,
				title: card.title,
				checked: card.checked,
				checkChar: card.checkChar,
				links: extractCardBoardLinks(card.title),
			})),
		})),
		archive: assigned.archive.map((card, archIdx) => ({
			id: card.id,
			index: archIdx,
			title: card.title,
			checked: card.checked,
			checkChar: card.checkChar,
			links: extractCardBoardLinks(card.title),
		})),
	};
}

// ---------------------------------------------------------------------------
// Semantic selectors & bounded batch `change` execution
// ---------------------------------------------------------------------------

export type LaneSelector = { readonly id: string } | { readonly title: string } | { readonly index: number };

export type ActiveCardSelector =
	| { readonly id: string }
	| { readonly lane: LaneSelector; readonly index: number; readonly expectedTitle?: string | undefined };

export type ArchiveCardSelector =
	| { readonly id: string }
	| { readonly archiveIndex: number; readonly expectedTitle?: string | undefined };

export type KanbanOperation =
	| {
			readonly op: "add_lane";
			readonly title: string;
			readonly atIndex?: number | undefined;
			readonly clientId?: string | undefined;
	  }
	| { readonly op: "rename_lane"; readonly lane: LaneSelector; readonly title: string }
	| { readonly op: "move_lane"; readonly lane: LaneSelector; readonly toIndex: number }
	| { readonly op: "delete_lane"; readonly lane: LaneSelector; readonly allowNonEmpty?: boolean | undefined }
	| {
			readonly op: "add_card";
			readonly lane: LaneSelector;
			readonly title: string;
			readonly atIndex?: number | undefined;
			readonly checked?: boolean | undefined;
			readonly checkChar?: string | undefined;
			readonly clientId?: string | undefined;
	  }
	| { readonly op: "edit_card"; readonly card: ActiveCardSelector; readonly title: string }
	| {
			readonly op: "set_checked";
			readonly card: ActiveCardSelector;
			readonly checked: boolean;
			readonly checkChar?: string | undefined;
	  }
	| {
			readonly op: "move_card";
			readonly card: ActiveCardSelector;
			readonly toLane: LaneSelector;
			readonly toIndex?: number | undefined;
	  }
	| { readonly op: "archive_card"; readonly card: ActiveCardSelector }
	| {
			readonly op: "restore_card";
			readonly card: ArchiveCardSelector;
			readonly toLane?: LaneSelector | undefined;
			readonly atIndex?: number | undefined;
	  }
	| { readonly op: "delete_card"; readonly card: ActiveCardSelector }
	| { readonly op: "delete_archived_card"; readonly card: ArchiveCardSelector };

export interface SemanticBoardAnchor {
	readonly kind: "lane" | "card" | "archive";
	readonly targetId?: string | undefined;
	readonly laneIndex?: number | undefined;
	readonly laneTitle?: string | undefined;
	readonly cardIndex?: number | undefined;
	readonly rx: number;
	readonly ry: number;
}

function verifyIdMatchesRevision(id: string, revPrefix: string, label: string): void {
	if (/^new:[A-Za-z0-9_-]{1,64}$/.test(id)) return;
	const m = /^(?:lane|card|arch)-([0-9a-f]{64})-/.exec(id);
	if (!m) {
		throw new Error(`Invalid ${label} id "${id}". Read the board first and pass an id from that revision.`);
	}
	if (m[1] !== revPrefix) {
		throw new Error(
			`Stale ${label} id "${id}" belongs to revision ${m[1]}, not expected revision ${revPrefix}. Read the board again.`,
		);
	}
}

function validateClientId(
	clientId: string | undefined,
	seenClientIds: Set<string>,
	opLabel: string,
): string | undefined {
	if (clientId === undefined) return undefined;
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
		throw new Error(`${opLabel}: clientId must match ^[A-Za-z0-9_-]{1,64}$.`);
	}
	const fullId = `new:${clientId}`;
	if (seenClientIds.has(fullId)) {
		throw new Error(`${opLabel}: duplicate clientId "${clientId}" in batch.`);
	}
	seenClientIds.add(fullId);
	return fullId;
}

function resolveLaneStrict(
	doc: KanbanBoardDocument,
	sel: LaneSelector,
	revPrefix: string,
	lanesOrderMutated: boolean,
	opLabel: string,
): { readonly lane: KanbanLane; readonly laneIndex: number } {
	if ("id" in sel) {
		verifyIdMatchesRevision(sel.id, revPrefix, "lane");
		const idx = doc.lanes.findIndex((lane) => lane.id === sel.id);
		if (idx === -1) {
			throw new Error(`${opLabel}: lane id "${sel.id}" was not found.`);
		}
		return { lane: doc.lanes[idx]!, laneIndex: idx };
	}
	if ("index" in sel) {
		if (lanesOrderMutated) {
			throw new Error(
				`${opLabel}: lane positions shifted earlier in this batch; reference lanes by id or title instead of intermediate index ${sel.index}.`,
			);
		}
		if (!Number.isInteger(sel.index) || sel.index < 0 || sel.index >= doc.lanes.length) {
			throw new Error(
				`${opLabel}: lane index ${sel.index} is out of range (0..${Math.max(0, doc.lanes.length - 1)}).`,
			);
		}
		return { lane: doc.lanes[sel.index]!, laneIndex: sel.index };
	}
	const want = sel.title;
	if (!want) {
		throw new Error(`${opLabel}: lane title selector must not be empty.`);
	}
	const matches: number[] = [];
	for (let i = 0; i < doc.lanes.length; i += 1) {
		if (doc.lanes[i]!.title === want) matches.push(i);
	}
	if (matches.length === 0) {
		throw new Error(`${opLabel}: lane "${want}" was not found.`);
	}
	if (matches.length > 1) {
		throw new Error(
			`${opLabel}: lane title "${want}" is ambiguous (${matches.length} lanes match); use lane id or index.`,
		);
	}
	const idx = matches[0]!;
	return { lane: doc.lanes[idx]!, laneIndex: idx };
}

function resolveActiveCardStrict(
	doc: KanbanBoardDocument,
	sel: ActiveCardSelector,
	revPrefix: string,
	lanesOrderMutated: boolean,
	cardOrderMutatedLanes: ReadonlySet<string>,
	opLabel: string,
): { readonly lane: KanbanLane; readonly laneIndex: number; readonly card: KanbanCard; readonly cardIndex: number } {
	if ("id" in sel) {
		verifyIdMatchesRevision(sel.id, revPrefix, "card");
		for (let lIdx = 0; lIdx < doc.lanes.length; lIdx += 1) {
			const lane = doc.lanes[lIdx]!;
			const cIdx = lane.cards.findIndex((c) => c.id === sel.id);
			if (cIdx !== -1) {
				return { lane, laneIndex: lIdx, card: lane.cards[cIdx]!, cardIndex: cIdx };
			}
		}
		throw new Error(`${opLabel}: card id "${sel.id}" was not found in active lanes.`);
	}

	const { lane, laneIndex } = resolveLaneStrict(doc, sel.lane, revPrefix, lanesOrderMutated, opLabel);
	if (cardOrderMutatedLanes.has(lane.id)) {
		throw new Error(
			`${opLabel}: card positions in lane "${lane.title}" shifted earlier in this batch; target cards by id from read.`,
		);
	}
	if (!Number.isInteger(sel.index) || sel.index < 0 || sel.index >= lane.cards.length) {
		throw new Error(
			`${opLabel}: card index ${sel.index} is out of range in lane "${lane.title}" (0..${Math.max(0, lane.cards.length - 1)}).`,
		);
	}
	const card = lane.cards[sel.index]!;
	if (sel.expectedTitle !== undefined) {
		if (card.title !== sel.expectedTitle) {
			throw new Error(`${opLabel}: card at index ${sel.index} in lane "${lane.title}" did not match expectedTitle.`);
		}
	}
	return { lane, laneIndex, card, cardIndex: sel.index };
}

function resolveArchiveCardStrict(
	doc: KanbanBoardDocument,
	sel: ArchiveCardSelector,
	revPrefix: string,
	archiveOrderMutated: boolean,
	opLabel: string,
): { readonly card: KanbanCard; readonly archiveIndex: number } {
	if ("id" in sel) {
		verifyIdMatchesRevision(sel.id, revPrefix, "archive card");
		const idx = doc.archive.findIndex((c) => c.id === sel.id);
		if (idx === -1) {
			throw new Error(`${opLabel}: archive card id "${sel.id}" was not found.`);
		}
		return { card: doc.archive[idx]!, archiveIndex: idx };
	}
	if (archiveOrderMutated) {
		throw new Error(
			`${opLabel}: archive positions shifted earlier in this batch; target archived cards by id from read.`,
		);
	}
	if (!Number.isInteger(sel.archiveIndex) || sel.archiveIndex < 0 || sel.archiveIndex >= doc.archive.length) {
		throw new Error(
			`${opLabel}: archiveIndex ${sel.archiveIndex} is out of range (0..${Math.max(0, doc.archive.length - 1)}).`,
		);
	}
	const card = doc.archive[sel.archiveIndex]!;
	if (sel.expectedTitle !== undefined) {
		if (card.title !== sel.expectedTitle) {
			throw new Error(`${opLabel}: archive card at index ${sel.archiveIndex} did not match expectedTitle.`);
		}
	}
	return { card, archiveIndex: sel.archiveIndex };
}

function assertValidCheckChar(checkChar: string | undefined, opLabel: string): void {
	if (checkChar === undefined) return;
	if ([...checkChar].length !== 1 || checkChar === "]" || /[\s\p{Cc}\p{Cs}]/u.test(checkChar)) {
		throw new Error(`${opLabel}: checkChar must be a single non-whitespace character.`);
	}
}

function validateLaneTitleBounds(rawTitle: string, opLabel: string): string {
	if (rawTitle.length > MAX_LANE_TITLE_CHARS) {
		throw new Error(`${opLabel}: lane title exceeds ${MAX_LANE_TITLE_CHARS} characters.`);
	}
	if (/\p{Cs}/u.test(rawTitle)) throw new Error(`${opLabel}: invalid Unicode title.`);
	if (rawTitle.includes("\0")) throw new Error(`${opLabel}: invalid lane title.`);
	const clean = normalizeLaneTitle(rawTitle);
	if (!clean) {
		throw new Error(`${opLabel}: lane title must not be empty.`);
	}
	return clean;
}

function validateCardTitleBounds(rawTitle: string, opLabel: string): string {
	if (rawTitle.length > MAX_CARD_TITLE_CHARS) {
		throw new Error(`${opLabel}: card title exceeds ${MAX_CARD_TITLE_CHARS} characters.`);
	}
	if (/\p{Cs}/u.test(rawTitle)) throw new Error(`${opLabel}: invalid Unicode title.`);
	if (rawTitle.includes("\0")) {
		throw new Error(`${opLabel}: card title must not contain NUL bytes.`);
	}
	const clean = normalizeCardTitle(rawTitle);
	if (!clean.trim()) {
		throw new Error(`${opLabel}: card title must not be empty.`);
	}
	return clean;
}

export interface AppliedKanbanBatch {
	readonly doc: KanbanBoardDocument;
	readonly markdown: string;
	readonly appliedCount: number;
	readonly diff: BoardDiffSummary;
	readonly touchedAnchors: readonly SemanticBoardAnchor[];
}

/**
 * Applies `1..64` semantic operations atomically to `initialDoc` at `revision`.
 * Fails closed on any invalid selector, ambiguous duplicate lane title, out-of-range index,
 * stale ID prefix, or unsupported/uneditable output.
 */
export function applyKanbanOperations(
	initialDoc: KanbanBoardDocument,
	revision: string,
	operations: readonly KanbanOperation[],
): AppliedKanbanBatch {
	if (!initialDoc.editable) {
		throw new Error(initialDoc.unsupportedReason ?? "Board contains unsupported Markdown and cannot be edited.");
	}
	if (operations.length === 0 || operations.length > MAX_KANBAN_BATCH_OPS) {
		throw new Error(`Expected between 1 and ${MAX_KANBAN_BATCH_OPS} operations (received ${operations.length}).`);
	}

	const revPrefix = revisionPrefix(revision);
	let doc = assignRevisionIds(initialDoc, revision);
	const touchedAnchors: SemanticBoardAnchor[] = [];
	const moved = new Set<string>();
	const seenClientIds = new Set<string>();
	const base = doc;
	function checkTitle(sel: LaneSelector) {
		if (!("title" in sel)) return;
		const title = sel.title;
		const original = base.lanes.filter((l) => l.title === title);
		if (
			original.length &&
			(original.length !== 1 || !doc.lanes.some((l) => l.title === title && l.id === original[0]?.id))
		)
			throw new Error(`Lane title "${title}" is ambiguous or has changed; use an id.`);
	}
	let lanesOrderMutated = false;
	const cardOrderMutatedLanes = new Set<string>();
	let archiveOrderMutated = false;

	for (let stepIdx = 0; stepIdx < operations.length; stepIdx += 1) {
		const op = operations[stepIdx]!;
		const opLabel = `Operation #${stepIdx + 1} (${op.op})`;

		if ("lane" in op) checkTitle(op.lane);
		if ("toLane" in op && op.toLane) checkTitle(op.toLane);
		if ("card" in op && "lane" in op.card) checkTitle(op.card.lane);
		switch (op.op) {
			case "add_lane": {
				const cleanTitle = validateLaneTitleBounds(op.title, opLabel);
				if (
					op.atIndex !== undefined &&
					(!Number.isInteger(op.atIndex) || op.atIndex < 0 || op.atIndex > doc.lanes.length)
				) {
					throw new Error(`${opLabel}: atIndex ${op.atIndex} is out of range (0..${doc.lanes.length}).`);
				}
				const laneId =
					validateClientId(op.clientId, seenClientIds, opLabel) ??
					`lane-${revPrefix}-new-${stepIdx}-${fnv1aHex(cleanTitle)}`;
				const targetIdx = op.atIndex ?? doc.lanes.length;
				doc = addLane(doc, cleanTitle, { atIndex: targetIdx, id: laneId });
				lanesOrderMutated = true;
				touchedAnchors.push({
					kind: "lane",
					targetId: laneId,
					laneIndex: targetIdx,
					laneTitle: cleanTitle,
					rx: 0.5,
					ry: 0.08,
				});
				break;
			}
			case "rename_lane": {
				const cleanTitle = validateLaneTitleBounds(op.title, opLabel);
				const { lane, laneIndex } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				doc = renameLane(doc, lane.id, cleanTitle);
				touchedAnchors.push({
					kind: "lane",
					targetId: lane.id,
					laneIndex,
					laneTitle: cleanTitle,
					rx: 0.45,
					ry: 0.08,
				});
				break;
			}
			case "move_lane": {
				const { lane } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				if (!Number.isInteger(op.toIndex) || op.toIndex < 0 || op.toIndex >= doc.lanes.length) {
					throw new Error(
						`${opLabel}: toIndex ${op.toIndex} is out of range (0..${Math.max(0, doc.lanes.length - 1)}).`,
					);
				}
				moved.add(lane.id);
				doc = moveLane(doc, lane.id, op.toIndex);
				lanesOrderMutated = true;
				touchedAnchors.push({
					kind: "lane",
					targetId: lane.id,
					laneIndex: op.toIndex,
					laneTitle: lane.title,
					rx: 0.5,
					ry: 0.08,
				});
				break;
			}
			case "delete_lane": {
				const { lane, laneIndex } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				if (lane.cards.length > 0 && op.allowNonEmpty !== true) {
					throw new Error(
						`${opLabel}: lane "${lane.title}" still has ${lane.cards.length} card(s); set allowNonEmpty: true to delete it.`,
					);
				}
				if (!canDeleteLane(doc, lane.id)) {
					throw new Error(
						`${opLabel}: cannot delete the last active lane "${lane.title}" while an Archive section exists.`,
					);
				}
				touchedAnchors.push({
					kind: "lane",
					targetId: lane.id,
					laneIndex,
					laneTitle: lane.title,
					rx: 0.5,
					ry: 0.08,
				});
				doc = deleteLane(doc, lane.id);
				lanesOrderMutated = true;
				break;
			}
			case "add_card": {
				const cleanTitle = validateCardTitleBounds(op.title, opLabel);
				assertValidCheckChar(op.checkChar, opLabel);
				const { lane, laneIndex } = resolveLaneStrict(doc, op.lane, revPrefix, lanesOrderMutated, opLabel);
				if (
					op.atIndex !== undefined &&
					(!Number.isInteger(op.atIndex) || op.atIndex < 0 || op.atIndex > lane.cards.length)
				) {
					throw new Error(`${opLabel}: atIndex ${op.atIndex} is out of range (0..${lane.cards.length}).`);
				}
				const targetCardIdx = op.atIndex ?? lane.cards.length;
				const cardId =
					validateClientId(op.clientId, seenClientIds, opLabel) ??
					`card-${revPrefix}-new-${stepIdx}-${fnv1aHex(cleanTitle)}`;
				const added = addCard(doc, lane.id, cleanTitle, {
					atIndex: targetCardIdx,
					checked: op.checked,
					checkChar: op.checkChar,
					id: cardId,
				});
				doc = added.board;
				cardOrderMutatedLanes.add(lane.id);
				touchedAnchors.push({
					kind: "card",
					targetId: cardId,
					laneIndex,
					laneTitle: lane.title,
					cardIndex: targetCardIdx,
					rx: 0.5,
					ry: 0.5,
				});
				break;
			}
			case "edit_card": {
				const cleanTitle = validateCardTitleBounds(op.title, opLabel);
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				doc = updateCardTitle(doc, lane.id, card.id, cleanTitle);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.55,
					ry: 0.5,
				});
				break;
			}
			case "set_checked": {
				assertValidCheckChar(op.checkChar, opLabel);
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				doc = setCardChecked(doc, lane.id, card.id, op.checked, op.checkChar);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.14,
					ry: 0.4,
				});
				break;
			}
			case "move_card": {
				const { lane: fromLane, card } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				const { lane: toLane, laneIndex: toLaneIdx } = resolveLaneStrict(
					doc,
					op.toLane,
					revPrefix,
					lanesOrderMutated,
					opLabel,
				);
				const maxIndex = fromLane.id === toLane.id ? Math.max(0, toLane.cards.length - 1) : toLane.cards.length;
				if (
					op.toIndex !== undefined &&
					(!Number.isInteger(op.toIndex) || op.toIndex < 0 || op.toIndex > maxIndex)
				) {
					throw new Error(`${opLabel}: toIndex ${op.toIndex} is out of range (0..${maxIndex}).`);
				}
				moved.add(card.id);
				doc = moveCard(doc, {
					cardId: card.id,
					fromLaneId: fromLane.id,
					toLaneId: toLane.id,
					...(op.toIndex !== undefined ? { toIndex: op.toIndex } : {}),
				});
				cardOrderMutatedLanes.add(fromLane.id);
				cardOrderMutatedLanes.add(toLane.id);
				const updatedDest = doc.lanes[toLaneIdx];
				const landedIdx = updatedDest?.cards.findIndex((c) => c.id === card.id) ?? 0;
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex: toLaneIdx,
					laneTitle: toLane.title,
					cardIndex: Math.max(0, landedIdx),
					rx: 0.5,
					ry: 0.5,
				});
				break;
			}
			case "archive_card": {
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.85,
					ry: 0.4,
				});
				moved.add(card.id);
				doc = archiveCard(doc, lane.id, card.id);
				cardOrderMutatedLanes.add(lane.id);
				archiveOrderMutated = true;
				break;
			}
			case "restore_card": {
				const { card } = resolveArchiveCardStrict(doc, op.card, revPrefix, archiveOrderMutated, opLabel);
				if (!op.toLane && lanesOrderMutated) throw new Error(`${opLabel}: lane positions shifted; specify toLane.`);
				const dest = op.toLane
					? resolveLaneStrict(doc, op.toLane, revPrefix, lanesOrderMutated, opLabel)
					: undefined;
				if (
					op.atIndex !== undefined &&
					(!Number.isInteger(op.atIndex) ||
						op.atIndex < 0 ||
						op.atIndex > ((dest?.lane ?? doc.lanes[0])?.cards.length ?? 0))
				) {
					throw new Error(
						`${opLabel}: atIndex ${op.atIndex} is out of range (0..${(dest?.lane ?? doc.lanes[0])?.cards.length ?? 0}).`,
					);
				}
				moved.add(card.id);
				doc = restoreArchivedCard(doc, card.id, dest?.lane.id, op.atIndex);
				const landedLaneIdx = dest ? dest.laneIndex : 0;
				const landedLane = doc.lanes[landedLaneIdx];
				if (landedLane) cardOrderMutatedLanes.add(landedLane.id);
				else lanesOrderMutated = true;
				archiveOrderMutated = true;
				const landedCardIdx = landedLane
					? Math.max(
							0,
							landedLane.cards.findIndex((c) => c.id === card.id),
						)
					: 0;
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex: landedLaneIdx,
					laneTitle: landedLane?.title ?? "Backlog",
					cardIndex: landedCardIdx,
					rx: 0.5,
					ry: 0.5,
				});
				break;
			}
			case "delete_card": {
				const { lane, laneIndex, card, cardIndex } = resolveActiveCardStrict(
					doc,
					op.card,
					revPrefix,
					lanesOrderMutated,
					cardOrderMutatedLanes,
					opLabel,
				);
				touchedAnchors.push({
					kind: "card",
					targetId: card.id,
					laneIndex,
					laneTitle: lane.title,
					cardIndex,
					rx: 0.85,
					ry: 0.4,
				});
				doc = deleteCard(doc, lane.id, card.id);
				cardOrderMutatedLanes.add(lane.id);
				break;
			}
			case "delete_archived_card": {
				const { card } = resolveArchiveCardStrict(doc, op.card, revPrefix, archiveOrderMutated, opLabel);
				touchedAnchors.push({ kind: "archive", targetId: card.id, rx: 0.5, ry: 0.5 });
				doc = deleteArchivedCard(doc, card.id);
				archiveOrderMutated = true;
				break;
			}
			default:
				throw new Error(`${opLabel}: unknown operation.`);
		}
	}

	const markdown = serializeKanbanMarkdown(doc);
	if (markdown.length > KANBAN_MAX_BYTES || new TextEncoder().encode(markdown).byteLength > KANBAN_MAX_BYTES)
		throw new Error("Board exceeds the byte limit.");
	const verified = parseKanbanMarkdown(markdown);
	if (!verified.editable) {
		throw new Error(verified.unsupportedReason ?? "Resulting board Markdown is not lossless-editable.");
	}

	return {
		doc,
		markdown,
		appliedCount: operations.length,
		diff: diffKanbanBoards(base, doc, moved),
		touchedAnchors: touchedAnchors.slice(0, 12),
	};
}

// ---------------------------------------------------------------------------
// Truthful structural AST diffing (`diffKanbanBoards`)
// ---------------------------------------------------------------------------

export type BoardChangeKind =
	| "lane_added"
	| "lane_renamed"
	| "lane_reordered"
	| "lane_deleted"
	| "card_added"
	| "card_edited"
	| "card_completed"
	| "card_reopened"
	| "card_moved"
	| "card_archived"
	| "card_restored"
	| "card_deleted";

export interface BoardChangeItem {
	readonly kind: BoardChangeKind;
	readonly laneTitle?: string | undefined;
	readonly fromLaneTitle?: string | undefined;
	readonly sameLane?: boolean | undefined;
	readonly laneIndex?: number | undefined;
	readonly cardIndex?: number | undefined;
	readonly titleExcerpt?: string | undefined;
	readonly beforeExcerpt?: string | undefined;
	readonly afterExcerpt?: string | undefined;
}

export interface BoardDiffSummary {
	readonly totalChanges: number;
	readonly summary: string;
	readonly items: readonly BoardChangeItem[];
}

function truncateExcerpt(text: string, maxChars = MAX_EXCERPT_CHARS): string {
	const clean = text.trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, maxChars - 1)}…`;
}

export function cardFirstLineExcerpt(title: string, maxChars = 80): string {
	const first = (title.split("\n")[0] ?? "").trim();
	return truncateExcerpt(first || title, maxChars);
}

interface Entry {
	card: KanbanCard;
	laneIndex: number;
	cardIndex: number;
	laneTitle: string;
	laneKey: string;
}

// A server-validated batch retains IDs across edits. Disk snapshots do not: match exact
// occurrences, then unambiguous title/slot changes, never claim a particular reordered
// item when several explanations fit. IDs and private draft text never go into the file.
export function diffKanbanBoards(
	before: KanbanBoardDocument,
	after: KanbanBoardDocument,
	moved?: ReadonlySet<string>,
): BoardDiffSummary {
	const items: BoardChangeItem[] = [];
	let totalChanges = 0;
	const add = (item: BoardChangeItem) => {
		totalChanges++;
		if (items.length < MAX_DIFF_ITEMS) items.push(item);
	};
	if (!before.editable || !after.editable) return { totalChanges, summary: "Board changed; review source", items };
	function lanes(doc: KanbanBoardDocument) {
		const counts = new Map<string, number>();
		return doc.lanes.map((lane, index) => {
			const n = counts.get(lane.title) ?? 0;
			counts.set(lane.title, n + 1);
			return { lane, index, key: moved ? lane.id : `${n}:${lane.title}` };
		});
	}
	const left = lanes(before),
		right = lanes(after);
	const byKey = new Map(left.map((row) => [row.key, row]));
	const newKeys = new Set(right.map((row) => row.key));
	// A single changed heading at the same position, with identical card content.
	if (!moved && left.length === right.length) {
		const missing = left.filter((row) => !newKeys.has(row.key)),
			fresh = right.filter((row) => !byKey.has(row.key));
		const a = missing[0],
			b = fresh[0];
		if (
			missing.length === 1 &&
			fresh.length === 1 &&
			a &&
			b &&
			a.index === b.index &&
			a.lane.cards.length === b.lane.cards.length &&
			a.lane.cards.every((c, i) => c.title === b.lane.cards[i]?.title)
		) {
			b.key = a.key;
			newKeys.add(a.key);
		}
	}
	// A retained item's relative order can change even when its absolute index does not.
	const reordered = (indices: readonly number[]) => {
		const changed = new Set<number>();
		let max = -1;
		for (const i of indices) {
			if (i < max) changed.add(i);
			max = Math.max(max, i);
		}
		let min = Infinity;
		for (let k = indices.length - 1; k >= 0; k--) {
			const i = indices[k]!;
			if (i > min) changed.add(i);
			min = Math.min(min, i);
		}
		return changed;
	};
	const reorderedLanes = reordered(
		right.flatMap((r) => {
			const old = byKey.get(r.key);
			return old ? [old.index] : [];
		}),
	);
	let lastLane = -1;
	for (const row of right) {
		const old = byKey.get(row.key);
		const laneTitle = truncateExcerpt(row.lane.title);
		const laneIndex = row.index;
		if (!old) {
			add({ kind: "lane_added", laneTitle, laneIndex });
			continue;
		}
		if (old.lane.title !== row.lane.title)
			add({ kind: "lane_renamed", fromLaneTitle: truncateExcerpt(old.lane.title), laneTitle, laneIndex });
		if (moved ? moved.has(row.key) && reorderedLanes.has(old.index) : old.index < lastLane)
			add({ kind: "lane_reordered", ...(moved ? { laneTitle, laneIndex } : {}) });
		lastLane = old.index;
	}
	for (const row of left)
		if (!newKeys.has(row.key)) add({ kind: "lane_deleted", laneTitle: truncateExcerpt(row.lane.title) });
	function entries(doc: KanbanBoardDocument, rows: typeof left) {
		const result: Entry[] = [];
		for (const { lane, index, key } of rows) {
			const laneTitle = truncateExcerpt(lane.title);
			lane.cards.forEach(
				(card, cardIndex) => void result.push({ card, cardIndex, laneIndex: index, laneTitle, laneKey: key }),
			);
		}
		doc.archive.forEach(
			(card, cardIndex) =>
				void result.push({ card, cardIndex, laneIndex: -1, laneTitle: "Archive", laneKey: "archive" }),
		);
		return result;
	}
	const previous = entries(before, left),
		next = entries(after, right);
	const unused = new Set(previous);
	const matched = new Map<Entry, Entry>();
	// Reverse buckets plus pop preserve source order, including repeated titles.
	function pair(key: (entry: Entry) => string, unique = false) {
		const buckets = new Map<string, Entry[]>();
		const repeated = new Set<string>();
		const seen = new Set<string>();
		for (let i = previous.length - 1; i >= 0; i--) {
			const entry = previous[i]!;
			if (!unused.has(entry)) continue;
			const k = key(entry);
			const list = buckets.get(k);
			if (list) list.push(entry);
			else buckets.set(k, [entry]);
		}
		if (unique)
			for (const e of next) {
				if (matched.has(e)) continue;
				const k = key(e);
				if (seen.has(k)) repeated.add(k);
				seen.add(k);
			}
		for (const e of next) {
			if (matched.has(e)) continue;
			const k = key(e);
			const list = buckets.get(k);
			if (!list?.length || (unique && (list.length !== 1 || repeated.has(k)))) continue;
			const old = list.pop()!;
			unused.delete(old);
			matched.set(e, old);
		}
	}
	if (moved) pair((e) => e.card.id);
	else {
		// Use small integer lane keys: a long heading must not be copied per card.
		const keys = new Map([...byKey.keys(), ...newKeys].map((k, i) => [k, i]));
		pair((e) => `${keys.get(e.laneKey)}:${e.card.checkChar}:${e.card.title}`);
		pair((e) => `${keys.get(e.laneKey)}:${e.card.title}`, true);
		pair((e) => e.card.title, true);
		pair((e) => `${keys.get(e.laneKey)}:${e.cardIndex}`);
	}
	const groups = new Map<string, number[]>();
	for (const e of next) {
		const old = matched.get(e);
		if (old && e.laneKey === old.laneKey) {
			const list = groups.get(e.laneKey);
			if (list) list.push(old.cardIndex);
			else groups.set(e.laneKey, [old.cardIndex]);
		}
	}
	const inversions = new Map(Array.from(groups, ([k, v]) => [k, reordered(v)]));
	const reported = new Set<string>();
	for (const e of next) {
		const old = matched.get(e);
		const target = {
			laneTitle: e.laneTitle,
			laneIndex: e.laneIndex,
			cardIndex: e.cardIndex,
			titleExcerpt: cardFirstLineExcerpt(e.card.title),
		};
		if (!old) {
			add({ kind: "card_added", ...target });
			continue;
		}
		if (old.laneKey !== e.laneKey)
			add({
				kind: e.laneIndex === -1 ? "card_archived" : old.laneIndex === -1 ? "card_restored" : "card_moved",
				fromLaneTitle: old.laneTitle,
				sameLane: false,
				...target,
			});
		else if (inversions.get(e.laneKey)?.has(old.cardIndex)) {
			if (moved?.has(e.card.id)) add({ kind: "card_moved", fromLaneTitle: e.laneTitle, sameLane: true, ...target });
			if (!moved && !reported.has(e.laneKey)) {
				reported.add(e.laneKey);
				add({
					kind: "card_moved",
					fromLaneTitle: e.laneTitle,
					laneTitle: e.laneTitle,
					laneIndex: e.laneIndex,
					sameLane: true,
				});
			}
		}
		if (old.card.checked !== e.card.checked && (old.laneIndex === -1) === (e.laneIndex === -1))
			add({ kind: e.card.checked ? "card_completed" : "card_reopened", ...target });
		if (
			old.card.title !== e.card.title ||
			(old.card.checked === e.card.checked && old.card.checkChar !== e.card.checkChar)
		)
			add({
				kind: "card_edited",
				...target,
				beforeExcerpt: truncateExcerpt(`[${old.card.checkChar}] ${old.card.title}`),
				afterExcerpt: truncateExcerpt(`[${e.card.checkChar}] ${e.card.title}`),
			});
	}
	for (const old of unused)
		add({
			kind: "card_deleted",
			laneTitle: old.laneTitle,
			titleExcerpt: cardFirstLineExcerpt(old.card.title),
			beforeExcerpt: truncateExcerpt(old.card.title),
		});
	return {
		items,
		totalChanges,
		summary:
			totalChanges > 1 ? `Applied ${totalChanges} board changes` : truncateExcerpt(summarizeDiffItems(items), 300),
	};
}

function summarizeDiffItems(items: readonly BoardChangeItem[]): string {
	if (items.length === 0) {
		return "Board file updated";
	}
	if (items.length === 1) {
		const one = items[0]!;
		switch (one.kind) {
			case "lane_added":
				return `Added lane "${one.laneTitle}"`;
			case "lane_renamed":
				return `Renamed lane "${one.fromLaneTitle}" to "${one.laneTitle}"`;
			case "lane_reordered":
				return "Reordered lanes";
			case "lane_deleted":
				return `Deleted lane "${one.laneTitle}"`;
			case "card_added":
				return `Added "${one.titleExcerpt}" to ${one.laneTitle}`;
			case "card_edited":
				return `Edited "${one.titleExcerpt}" in ${one.laneTitle}`;
			case "card_completed":
				return `Completed "${one.titleExcerpt}"`;
			case "card_reopened":
				return `Reopened "${one.titleExcerpt}"`;
			case "card_moved":
				if (!one.titleExcerpt) return `Cards reordered in ${one.laneTitle}`;
				return one.sameLane
					? `Reordered "${one.titleExcerpt}" in ${one.laneTitle}`
					: `Moved "${one.titleExcerpt}" to ${one.laneTitle}`;
			case "card_archived":
				return `Archived "${one.titleExcerpt}"`;
			case "card_restored":
				return `Restored "${one.titleExcerpt}" to ${one.laneTitle}`;
			case "card_deleted":
				return `Deleted "${one.titleExcerpt}" from ${one.laneTitle}`;
		}
	}
	return `Applied ${items.length} board changes`;
}
