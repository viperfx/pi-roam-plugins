// Pure session Plan Markdown parser, 3-state checklist normaliser, atomic edit/patch/update engine,
// and prompt helpers for `rcarmo.plan`.

import type { SyntaxNode } from "@lezer/common";
import { parser, Table } from "@lezer/markdown";
import { MAX_PLAN_BYTES, MAX_PLAN_STEP_CHARS } from "../../shared/plan-contract.ts";
export { MAX_PLAN_BYTES, MAX_PLAN_STEP_CHARS };

// Limits for new writes. Older saved plans still expose every status to readers.
export const MAX_PLAN_ITEMS = 512;
export const MAX_PLAN_EDITS = 256;
export const MAX_PLAN_PATCHES = 256;

export type PlanItemStatus = "pending" | "in_progress" | "completed";

export type PlanItem = {
	step: string;
	status: PlanItemStatus;
};

export type UpdatePlanArgs = {
	explanation?: string;
	plan: PlanItem[];
};

export type SessionPlanSnapshot = {
	session: string;
	adopted: boolean;
	markdown: string;
	updatedAt: string | null;
	revision: number;
};

export type StructuredSessionPlan = SessionPlanSnapshot & {
	explanation: string | null;
	plan: PlanItem[];
};

export type PlanProgressSummary = {
	readonly total: number;
	readonly completed: number;
	readonly inProgress: number;
	readonly pending: number;
	readonly percent: number;
};

export type PlanEditOperation = "replace" | "delete" | "insert_after" | "insert_before" | "append" | "prepend";

export type PlanEditBlock = {
	readonly operation?: PlanEditOperation;
	readonly oldText?: string;
	readonly newText?: string;
	readonly anchorText?: string;
	readonly text?: string;
};

export type PlanPatchOperation = "add" | "update" | "remove";
export type PlanPatchPosition = "start" | "end";

export type PlanPatchBlock = {
	readonly operation: PlanPatchOperation;
	readonly index?: number;
	readonly match?: string;
	readonly step?: string;
	readonly status?: PlanItemStatus;
	readonly position?: PlanPatchPosition;
	readonly before?: string;
	readonly after?: string;
};

export type PlanAction = "propose" | "read" | "write" | "edit" | "patch" | "update" | "reset";

export const DEFAULT_PLAN = [
	"- [ ] Update this plan thoroughly with ongoing work",
	"- [ ] Clarify the current objective",
	"- [ ] Do the next concrete step",
	"- [ ] Verify the result",
	"- [ ] Report progress and next step",
].join("\n");

const CHECKLIST_LINE_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX-])\](?!\(|\[)(\s*)(.*)$/;
const ENCODER = new TextEncoder();
// Keep GFM table boundaries; Plan interprets all three task markers itself.
const PLAN_MARKDOWN = parser.configure(Table);

export function utf8ByteLength(value: string): number {
	return ENCODER.encode(value).byteLength;
}

export function assertPlanByteLimit(value: string): void {
	const bytes = utf8ByteLength(value);
	if (bytes > MAX_PLAN_BYTES) {
		throw new Error(`Plan exceeds maximum size (${bytes} bytes > ${MAX_PLAN_BYTES} bytes).`);
	}
}

function normalizeLineEndings(value: unknown): string {
	return typeof value === "string" ? value.replace(/\r\n/g, "\n") : "";
}

function normalizeText(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value.trim() : fallback;
}

export function statusFromMarkdownMarker(marker: string): PlanItemStatus {
	if (marker.toLowerCase() === "x") return "completed";
	if (marker === "-") return "in_progress";
	return "pending";
}

function markerForStatus(status: PlanItemStatus): string {
	switch (status) {
		case "completed":
			return "x";
		case "in_progress":
			return "-";
		case "pending":
			return " ";
	}
}

function normalizePlanStep(value: unknown): string {
	return normalizeText(value).replace(/\s+/g, " ");
}

function assertPlanStepLength(step: string, label = "Plan step"): void {
	if (step.length > MAX_PLAN_STEP_CHARS) {
		throw new Error(
			`${label} exceeds maximum step length (${step.length} characters > ${MAX_PLAN_STEP_CHARS} characters). Shorten the step and retry.`,
		);
	}
}

export function normalizePlanStatus(value: unknown): PlanItemStatus {
	if (value === "pending" || value === "in_progress" || value === "completed") return value;
	throw new Error(`Invalid plan status ${JSON.stringify(value)}; expected pending, in_progress, or completed.`);
}

export function normalizeUpdatePlanArgs(input: unknown): UpdatePlanArgs {
	const raw = input && typeof input === "object" ? (input as { explanation?: unknown; plan?: unknown }) : {};
	if (!Array.isArray(raw.plan)) throw new Error("plan action=update requires a plan array.");
	if (raw.plan.length > MAX_PLAN_ITEMS) {
		throw new Error(`plan update accepts at most ${MAX_PLAN_ITEMS} items (got ${raw.plan.length}).`);
	}
	let inProgressCount = 0;
	const plan = raw.plan.map((item, index): PlanItem => {
		const entry = item && typeof item === "object" ? (item as { step?: unknown; status?: unknown }) : {};
		const step = normalizePlanStep(entry.step);
		if (!step) throw new Error(`plan update item ${index + 1} requires a non-empty step.`);
		assertPlanStepLength(step, `plan update item ${index + 1} step`);
		const status = normalizePlanStatus(entry.status);
		if (status === "in_progress") inProgressCount += 1;
		return { step, status };
	});
	if (inProgressCount > 1) throw new Error("plan update accepts at most one in_progress step.");
	const explanation = normalizeText(raw.explanation);
	return explanation ? { explanation, plan } : { plan };
}

type ChecklistItemRef = PlanItem & {
	readonly from: number;
	readonly lineEnd: number;
	readonly itemEnd: number;
	readonly markerAt: number;
	readonly textAt: number;
	readonly prefix: string;
	readonly spacing: string;
};

function lineEnd(markdown: string, from: number): number {
	const newline = markdown.indexOf("\n", from);
	return newline === -1 ? markdown.length : newline;
}

type MarkdownBlockRef = {
	readonly kind: string;
	readonly from: number;
	readonly to: number | null;
	readonly owner: number | null;
};

type PlanHeading = { readonly from: number; readonly label: string };

/** Use the parser's marker ranges; the remaining label is plain text in the preview. */
function headingLabel(markdown: string, node: SyntaxNode): string {
	let text = "";
	let start = node.from;
	for (let child = node.firstChild; child; child = child.nextSibling) {
		if (child.name !== "HeaderMark" && child.name !== "Comment" && child.name !== "HTMLTag") continue;
		text += markdown.slice(start, child.from);
		start = child.to;
	}
	return (text + markdown.slice(start, node.to)).replace(/\s+/g, " ").trim();
}

/** Recognise Plan's markers only in the first paragraph of an actual Markdown list item. */
function scanPlan(markdown: string, { trackBlocks = false, trackHeadings = false } = {}) {
	const items: ChecklistItemRef[] = [];
	const notes: string[] = [];
	const blocks: MarkdownBlockRef[] = [];
	const headings: PlanHeading[] = [];
	PLAN_MARKDOWN.parse(markdown).iterate({
		enter(node) {
			if (
				trackHeadings &&
				(node.name.startsWith("ATXHeading") || node.name.startsWith("SetextHeading")) &&
				node.node.parent?.name === "Document"
			) {
				const label = headingLabel(markdown, node.node);
				if (label) headings.push({ from: node.from, label });
			}
			if (trackBlocks && (node.type.is("LeafBlock") || node.name === "ListItem" || node.name === "Blockquote")) {
				let parent = node.node.parent;
				while (parent && parent.name !== "ListItem" && parent.name !== "Blockquote") parent = parent.parent;
				blocks.push({
					kind: node.name,
					from: node.from,
					// An ancestor item legitimately grows when adding a sibling to its children.
					to: node.name === "ListItem" ? null : node.to,
					owner: parent?.from ?? null,
				});
			}
			if (node.name === "Blockquote") {
				if (items.length === 0 && node.node.parent?.name === "Document") {
					for (const line of markdown.slice(node.from, node.to).split("\n")) {
						if (line.trimStart().startsWith(">")) notes.push(line.trim().replace(/^>\s?/, ""));
					}
				}
				return false; // Quoted examples are not part of the session checklist.
			}
			if (node.name !== "ListItem") return;
			const from = node.from === 0 ? 0 : markdown.lastIndexOf("\n", node.from - 1) + 1;
			const end = lineEnd(markdown, node.from);
			const match = CHECKLIST_LINE_RE.exec(markdown.slice(from, end));
			if (!match) return;
			const [, prefix, marker, spacing, text] = match;
			const step = normalizePlanStep(text);
			const listMarker = node.node.getChild("ListMark");
			const markerAt = from + prefix!.length + 1;
			if (
				!step ||
				from + prefix!.search(/\S/) !== listMarker?.from ||
				listMarker?.nextSibling?.name !== "Paragraph" ||
				listMarker.nextSibling.from !== markerAt - 1
			)
				return;
			items.push({
				from,
				lineEnd: end,
				itemEnd: lineEnd(markdown, Math.max(node.to, end)),
				markerAt,
				textAt: markerAt + 2 + spacing!.length,
				prefix: prefix!,
				spacing: spacing!,
				step,
				status: statusFromMarkdownMarker(marker!),
			});
		},
	});
	return { items, blocks, headings, explanation: notes.join("\n").trim() || null };
}

const ORDER_LIMIT = 6;

/** Absolute, one-based indices in proposed order. No gaps, duplicates, or padded endpoints. */
export function isPermutation(value: unknown): value is number[] {
	if (!Array.isArray(value) || value.length < 2 || value.length > ORDER_LIMIT) return false;
	const first = Math.min(...value.filter((n) => Number.isSafeInteger(n)));
	return (
		first >= 1 &&
		first + value.length - 1 <= MAX_PLAN_ITEMS &&
		value[0] !== first &&
		value.at(-1) !== first + value.length - 1 &&
		Array.from({ length: value.length }, (_, i) => first + i).every((n) => value.includes(n))
	);
}

/** Move only the exact source bytes covered by the same checks as a hand-edited draft. */
export function proposedOrder(saved: string, order: readonly number[]): OrderChange | undefined {
	if (!isPermutation(order) || saved.length > MAX_PLAN_BYTES) return;
	const items = scanPlan(saved).items;
	const start = Math.min(...order) - 1;
	const run = items.slice(start, start + order.length);
	if (
		run.length !== order.length ||
		run.some((item, i) => item.itemEnd !== item.lineEnd || (i > 0 && item.from !== run[i - 1]!.lineEnd + 1))
	)
		return;
	const lines = order.map((index) => {
		const item = items[index - 1]!;
		return saved.slice(item.from, item.lineEnd);
	});
	const draft = replaceRange(saved, run[0]!.from, run.at(-1)!.lineEnd, lines.join("\n"));
	const change = reviewableOrder(saved, draft);
	return change?.first === start + 1 && change.current.length === order.length ? change : undefined;
}

export interface OrderChange {
	readonly from: number;
	readonly to: number;
	readonly first: number;
	readonly current: readonly string[];
	readonly proposed: readonly string[];
}

/** One short run of intact task lines. Never infer task ownership from a checkbox-shaped line. */
export function reviewableOrder(saved: string, draft: string): OrderChange | undefined {
	if (saved.length !== draft.length || saved === draft || saved.includes("\r")) return;
	const before = scanPlan(saved).items;
	const after = scanPlan(draft).items;
	if (before.length !== after.length) return;
	const first = before.findIndex((item, index) => item.step !== after[index]!.step);
	if (first < 0) return;
	const last = before.findLastIndex((item, index) => item.step !== after[index]!.step);
	if (last - first + 1 > ORDER_LIMIT) return;

	const from = before[first]!.from;
	const to = before[last]!.lineEnd;
	if (saved.slice(0, from) !== draft.slice(0, from) || saved.slice(to) !== draft.slice(to)) return;

	function run(source: string, items: ChecklistItemRef[]) {
		if (items[first]!.from !== from || items[last]!.lineEnd !== to) return;
		const lines = items.slice(first, last + 1);
		for (const [index, item] of lines.entries()) {
			if (
				item.prefix !== "- " ||
				item.spacing !== " " ||
				item.itemEnd !== item.lineEnd ||
				(index > 0 && item.from !== lines[index - 1]!.lineEnd + 1) ||
				item.lineEnd - item.textAt > 120 ||
				items.filter(({ step }) => step === item.step).length !== 1
			)
				return;
		}
		return lines.map(({ from, lineEnd }) => source.slice(from, lineEnd));
	}
	const current = run(saved, before);
	const proposed = run(draft, after);
	if (!current || !proposed || !current.every((line) => proposed.includes(line))) return;
	return { from, to, first: first + 1, current, proposed };
}

const PREVIEW_LIMIT = 6;
const PREVIEW_CONTEXT_BEFORE = 2;

type PreviewStep = PlanItem & { readonly from: number };
type PreviewSection = { readonly heading: PlanHeading | undefined; readonly steps: PreviewStep[] };

/** Show a window around the in-progress step, or the tail if none is in progress. */
export function previewPlanMarkdown(markdownInput: string): {
	readonly sections: readonly PreviewSection[];
	readonly summary: PlanProgressSummary;
	readonly omittedBefore: number;
	readonly omittedAfter: number;
} {
	const { items, headings } = scanPlan(normalizeLineEndings(markdownInput), { trackHeadings: true });
	const current = items.findIndex(({ status }) => status === "in_progress");
	const lastStart = Math.max(0, items.length - PREVIEW_LIMIT);
	const start = current < 0 ? lastStart : Math.min(lastStart, Math.max(0, current - PREVIEW_CONTEXT_BEFORE));
	const shown = items.slice(start, start + PREVIEW_LIMIT);

	const sections: PreviewSection[] = [];
	let headingIndex = -1;
	for (const { from, step, status } of shown) {
		while (headings[headingIndex + 1] && headings[headingIndex + 1]!.from < from) headingIndex += 1;
		const heading = headings[headingIndex];
		let section = sections.at(-1);
		if (!section || section.heading !== heading) {
			section = { heading, steps: [] };
			sections.push(section);
		}
		section.steps.push({ from, step, status });
	}
	return {
		sections,
		summary: summarisePlan(items),
		omittedBefore: start,
		omittedAfter: items.length - start - shown.length,
	};
}

export function parsePlanMarkdown(markdownInput: unknown): {
	readonly explanation: string | null;
	readonly plan: PlanItem[];
	readonly inProgressCount: number;
} {
	const { items, explanation } = scanPlan(normalizeLineEndings(markdownInput));
	return {
		explanation,
		plan: items.map(({ step, status }) => ({ step, status })),
		inProgressCount: items.filter(({ status }) => status === "in_progress").length,
	};
}

export function parsePlanChecklist(markdownInput: unknown): PlanItem[] {
	return parsePlanMarkdown(markdownInput).plan;
}

export function summarisePlan(items: readonly PlanItem[]): PlanProgressSummary {
	const total = items.length;
	let completed = 0;
	let inProgress = 0;
	for (const item of items) {
		if (item.status === "completed") completed += 1;
		else if (item.status === "in_progress") inProgress += 1;
	}
	const pending = total - completed - inProgress;
	const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
	return { total, completed, inProgress, pending, percent };
}

function replaceRange(markdown: string, from: number, to: number, text: string): string {
	return markdown.slice(0, from) + text + markdown.slice(to);
}

function validatePlanItems(items: readonly PlanItem[]): void {
	if (items.length > MAX_PLAN_ITEMS) {
		throw new Error(`Plan Markdown can contain at most ${MAX_PLAN_ITEMS} checklist items (got ${items.length}).`);
	}
	for (const [index, item] of items.entries()) assertPlanStepLength(item.step, `Plan checklist item ${index + 1}`);
	if (items.filter(({ status }) => status === "in_progress").length > 1) {
		throw new Error("Plan Markdown can contain at most one in-progress checklist item (`[-]`).");
	}
}

export function normalizeStoredPlanMarkdown(markdownInput: unknown): string {
	let markdown = normalizeLineEndings(markdownInput);
	assertPlanByteLimit(markdown);
	const { items } = scanPlan(markdown);
	validatePlanItems(items);
	for (const item of items.toReversed()) {
		const normalized = `${markerForStatus(item.status)}]${item.spacing || " "}`;
		const stored = markdown.slice(item.markerAt, item.textAt);
		if (normalized !== stored) markdown = replaceRange(markdown, item.markerAt, item.textAt, normalized);
	}
	assertPlanByteLimit(markdown);
	return markdown;
}

function quoteMarkdownNote(note: string): string[] {
	return normalizeLineEndings(note)
		.split("\n")
		.map((line) => `> ${line.trim()}`.trimEnd());
}

export function updatePlanArgsToMarkdown(input: unknown): string {
	const args = normalizeUpdatePlanArgs(input);
	const lines: string[] = [];
	if (args.explanation) lines.push(...quoteMarkdownNote(args.explanation), "");
	for (const item of args.plan) lines.push(`- [${markerForStatus(item.status)}] ${item.step}`);
	const next = lines.join("\n").trimEnd();
	assertPlanByteLimit(next);
	return next;
}

export function structuredPlanDetails(snapshot: SessionPlanSnapshot): StructuredSessionPlan {
	const parsed = parsePlanMarkdown(snapshot.markdown);
	// The wire schema caps each label, not the number of items in an existing Plan.
	// Never omit an item's status: consumers such as Goals can stop when all are complete.
	return {
		...snapshot,
		explanation: parsed.explanation,
		plan: parsed.plan.map(({ step, status }) => ({
			step: step.slice(0, MAX_PLAN_STEP_CHARS).toWellFormed(),
			status,
		})),
	};
}

/**
 * Cycles (or explicitly sets) the status of 0-based checklist item `itemIndex`.
 * Promoting an item to `in_progress` automatically demotes any prior `in_progress` item to `pending`
 * so interactive 1-click status toggling always maintains the single-`in_progress` invariant.
 */
export function toggleChecklistItemStatus(
	markdownInput: string,
	itemIndex: number,
	explicitStatus?: PlanItemStatus,
): string {
	let markdown = normalizeLineEndings(markdownInput);
	assertPlanByteLimit(markdown);
	const { items } = scanPlan(markdown);
	const target = items[itemIndex];
	if (!target) throw new Error(`Checklist item index ${itemIndex + 1} is out of range.`);
	const nextStatus =
		explicitStatus ??
		(target.status === "pending" ? "in_progress" : target.status === "in_progress" ? "completed" : "pending");
	for (const item of items.toReversed()) {
		if (item === target) {
			markdown = replaceRange(markdown, item.markerAt, item.markerAt + 1, markerForStatus(nextStatus));
		} else if (nextStatus === "in_progress" && item.status === "in_progress") {
			markdown = replaceRange(markdown, item.markerAt, item.markerAt + 1, " ");
		}
	}
	validatePlanItems(scanPlan(markdown).items);
	return markdown;
}

function countOccurrences(haystack: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let index = 0;
	while (true) {
		const found = haystack.indexOf(needle, index);
		if (found < 0) return count;
		count += 1;
		index = found + needle.length;
	}
}

function normalizePlanEditOperation(edit: Partial<PlanEditBlock>): PlanEditOperation {
	const operation = edit.operation;
	if (
		operation === "replace" ||
		operation === "delete" ||
		operation === "insert_after" ||
		operation === "insert_before" ||
		operation === "append" ||
		operation === "prepend"
	) {
		return operation;
	}
	if (typeof edit.oldText === "string" && typeof edit.newText === "string") return "replace";
	throw new Error("Each plan edit needs operation replace, delete, insert_after, insert_before, append, or prepend.");
}

function requireEditText(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`Each plan edit ${field} must be a string.`);
	if (!value && field !== "newText") throw new Error(`Each plan edit ${field} must not be empty.`);
	return value;
}

function findUniqueAnchor(markdown: string, anchor: string, label = "anchorText"): { from: number; to: number } {
	const occurrences = countOccurrences(markdown, anchor);
	if (occurrences !== 1) {
		throw new Error(
			`Plan edit ${label} must match exactly once; got ${occurrences} matches for ${JSON.stringify(anchor)}.`,
		);
	}
	const from = markdown.indexOf(anchor);
	return { from, to: from + anchor.length };
}

export function applyPlanEdits(markdownInput: unknown, editsInput: unknown): string {
	const markdown = normalizeLineEndings(markdownInput);
	const edits = Array.isArray(editsInput) ? editsInput : [];
	if (edits.length === 0) throw new Error("plan action=edit requires at least one edit block.");
	if (edits.length > MAX_PLAN_EDITS) {
		throw new Error(`plan action=edit accepts at most ${MAX_PLAN_EDITS} edits (got ${edits.length}).`);
	}

	const ranges: { from: number; to: number; newText: string; order: number }[] = [];
	edits.forEach((raw, order) => {
		const edit = raw && typeof raw === "object" ? (raw as Partial<PlanEditBlock>) : {};
		const operation = normalizePlanEditOperation(edit);

		if (operation === "append") {
			ranges.push({
				from: markdown.length,
				to: markdown.length,
				newText: requireEditText(edit.text ?? edit.newText, "text"),
				order,
			});
			return;
		}
		if (operation === "prepend") {
			ranges.push({
				from: 0,
				to: 0,
				newText: requireEditText(edit.text ?? edit.newText, "text"),
				order,
			});
			return;
		}

		const label = operation === "replace" || operation === "delete" ? "oldText" : "anchorText";
		const anchor = requireEditText(edit.anchorText ?? edit.oldText, label);
		const range = findUniqueAnchor(markdown, anchor, label);
		if (operation === "replace") {
			ranges.push({ ...range, newText: requireEditText(edit.newText, "newText"), order });
		} else if (operation === "delete") {
			ranges.push({ ...range, newText: "", order });
		} else if (operation === "insert_before") {
			ranges.push({
				from: range.from,
				to: range.from,
				newText: requireEditText(edit.text ?? edit.newText, "text"),
				order,
			});
		} else {
			ranges.push({
				from: range.to,
				to: range.to,
				newText: requireEditText(edit.text ?? edit.newText, "text"),
				order,
			});
		}
	});

	ranges.sort((a, b) => a.from - b.from || a.order - b.order);
	for (let i = 1; i < ranges.length; i += 1) {
		if (ranges[i]!.from < ranges[i - 1]!.to) throw new Error("Plan edit blocks must not overlap.");
	}

	let next = "";
	let cursor = 0;
	for (const range of ranges) {
		next += markdown.slice(cursor, range.from) + range.newText;
		cursor = range.to;
	}
	return normalizeStoredPlanMarkdown(next + markdown.slice(cursor));
}

function normalizePatchOperation(value: unknown): PlanPatchOperation {
	if (value === "add" || value === "update" || value === "remove") return value;
	throw new Error("Each plan patch needs operation add, update, or remove.");
}

function normalizePatchPosition(value: unknown): PlanPatchPosition | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (value === "start" || value === "end") return value;
	throw new Error("Plan patch position must be start or end.");
}

function planPatchTargetIndex(
	items: readonly { readonly step: string }[],
	patch: Partial<PlanPatchBlock>,
	label = "patch",
): number {
	if (typeof patch.index === "number" && Number.isInteger(patch.index)) {
		const index = patch.index - 1;
		if (index < 0 || index >= items.length) {
			throw new Error(`Plan ${label} index ${patch.index} is out of range.`);
		}
		return index;
	}
	const match = normalizePlanStep(patch.match);
	if (!match) throw new Error(`Plan ${label} needs index or match.`);
	const matches = items
		.map((item, index) => ({ index, item }))
		.filter(({ item }) => item.step === match || item.step.includes(match));
	if (matches.length !== 1) {
		throw new Error(
			`Plan ${label} match must identify exactly one item; got ${matches.length} matches for ${JSON.stringify(match)}.`,
		);
	}
	return matches[0]!.index;
}

/** Insert before an item or after its entire Markdown block, using the anchor's own list style. */
function planPatchInsertion(items: readonly ChecklistItemRef[], patch: Partial<PlanPatchBlock>) {
	const position = normalizePatchPosition(patch.position);
	if (position === "start") return { item: items[0], before: true };
	if (position === "end") return { item: items.at(-1), before: false };
	const before = normalizePlanStep(patch.before);
	if (before) return { item: items[planPatchTargetIndex(items, { match: before }, "patch before")], before: true };
	const after = normalizePlanStep(patch.after);
	if (after) return { item: items[planPatchTargetIndex(items, { match: after }, "patch after")], before: false };
	return { item: items.at(-1), before: false };
}

/** Line edits can make Markdown reinterpret adjacent blocks. Compare untouched source ranges and their owners. */
function retainsMarkdownBlocks(
	before: readonly MarkdownBlockRef[],
	after: readonly MarkdownBlockRef[],
	from: number,
	to: number,
	length: number,
): boolean {
	const delta = length - (to - from);
	const shift = (at: number, start: boolean) => (at > to || (at === to && (start || to > from)) ? at + delta : at);
	const expected = before.filter((block) => block.from < from || block.from >= to);
	const actual = after.filter((block) => block.from < from || block.from >= from + length);
	return (
		expected.length === actual.length &&
		expected.every((block, index) => {
			const next = actual[index]!;
			return (
				next.kind === block.kind &&
				next.from === shift(block.from, true) &&
				next.to === (block.to === null ? null : shift(block.to, false)) &&
				next.owner === (block.owner === null ? null : shift(block.owner, true))
			);
		})
	);
}

/** Edits task markers and labels in place; notes, code and nested checklist structure stay attached. */
export function applyPlanPatches(markdownInput: unknown, patchesInput: unknown): string {
	const patches = Array.isArray(patchesInput) ? patchesInput : [];
	if (patches.length === 0) throw new Error("plan action=patch requires at least one patch block.");
	if (patches.length > MAX_PLAN_PATCHES) {
		throw new Error(`plan action=patch accepts at most ${MAX_PLAN_PATCHES} patches (got ${patches.length}).`);
	}
	let markdown = normalizeLineEndings(markdownInput);
	assertPlanByteLimit(markdown);
	let { items, blocks } = scanPlan(markdown, { trackBlocks: true });

	patches.forEach((raw, order) => {
		const patch = raw && typeof raw === "object" ? (raw as Partial<PlanPatchBlock>) : {};
		const operation = normalizePatchOperation(patch.operation);
		let from: number;
		let to: number;
		let text: string;
		let addedAt: number | undefined;
		if (operation === "add") {
			const step = normalizePlanStep(patch.step);
			if (!step) throw new Error(`Plan patch ${order + 1} add requires step.`);
			assertPlanStepLength(step, `Plan patch ${order + 1} add step`);
			const status = patch.status === undefined ? "pending" : normalizePlanStatus(patch.status);
			const { item, before } = planPatchInsertion(items, patch);
			const line = `${item?.prefix ?? "- "}[${markerForStatus(status)}] ${step}`;
			if (item && before) {
				from = to = addedAt = item.from;
				text = `${line}\n`;
			} else if (markdown === "") {
				from = to = addedAt = 0;
				text = line;
			} else {
				from = to = item?.itemEnd ?? (markdown.endsWith("\n") ? markdown.length - 1 : markdown.length);
				text = `\n${line}`;
				addedAt = from + 1;
			}
		} else {
			const index = planPatchTargetIndex(items, patch, `patch ${order + 1}`);
			const item = items[index]!;
			if (operation === "remove") {
				if (item.itemEnd !== item.lineEnd) {
					throw new Error(
						`Plan patch ${order + 1} cannot remove a task with notes or nested content. Use plan edit to preserve or move that content.`,
					);
				}
				from = item.lineEnd === markdown.length && item.from > 0 ? item.from - 1 : item.from;
				to = Math.min(item.lineEnd + 1, markdown.length);
				text = "";
			} else {
				const mark =
					patch.status === undefined
						? markdown[item.markerAt]!
						: markerForStatus(normalizePlanStatus(patch.status));
				from = item.markerAt;
				to = from + 1;
				text = mark;
				if (patch.step !== undefined) {
					const step = normalizePlanStep(patch.step);
					if (!step) throw new Error(`Plan patch ${order + 1} update step must not be empty.`);
					assertPlanStepLength(step, `Plan patch ${order + 1} update step`);
					to = item.lineEnd;
					text = `${mark}]${item.spacing || " "}${step}`;
				}
			}
		}
		const next = replaceRange(markdown, from, to, text);
		assertPlanByteLimit(next);
		const parsed = scanPlan(next, { trackBlocks: true });
		if (addedAt !== undefined) {
			const added = parsed.items.find((item) => item.from === addedAt);
			if (!added || added.itemEnd !== added.lineEnd) {
				throw new Error(
					`Plan patch ${order + 1} could not insert a task without changing the surrounding Markdown. Use plan edit to choose its location.`,
				);
			}
		}
		if (!retainsMarkdownBlocks(blocks, parsed.blocks, from, to, text.length)) {
			throw new Error(
				`Plan patch ${order + 1} would change the structure of surrounding Markdown. Use plan edit to make that change explicitly.`,
			);
		}
		markdown = next;
		({ items, blocks } = parsed);
	});

	validatePlanItems(items);
	return markdown;
}

/** Normalises aliases (`get -> read`, `set -> write`), inferred actions, and single-block edit shorthands. */
export function preparePlanArguments(args: unknown): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		throw new Error("Plan tool requires an arguments object.");
	}
	const input = { ...(args as Record<string, unknown>) };
	if (input.action === "get") input.action = "read";
	else if (input.action === "set") input.action = "write";
	else if (input.action === undefined) {
		if (Array.isArray(input.plan)) input.action = "update";
		else if (Array.isArray(input.patches)) input.action = "patch";
		else if (Array.isArray(input.edits)) input.action = "edit";
		else if (typeof input.markdown === "string") input.action = "write";
		else input.action = "read";
	}
	if (
		input.action === "edit" &&
		!Array.isArray(input.edits) &&
		typeof input.oldText === "string" &&
		typeof input.newText === "string"
	) {
		input.edits = [{ oldText: input.oldText, newText: input.newText }];
	}
	return input;
}

/** Builds the continuation prompt sent when a participant clicks Submit to model in the Plan pane. */
export function buildPlanSubmissionPrompt(markdown: string): string {
	// A checklist containing a code fence must not break out of the prompt's fence.
	const longestRun = Math.max(0, ...[...markdown.matchAll(/`+/g)].map((m) => m[0].length));
	const fence = "`".repeat(Math.max(3, longestRun + 1));
	return [
		"Use this `plan` checklist as the working session plan.",
		"",
		"- Continue with the next relevant item.",
		"- Update the plan as work changes or completes using the `rcarmo__plan` tools.",
		"- Prefer `rcarmo__plan__patch` (`action=patch`) for multi-item updates or `rcarmo__plan__update` (`action=update`) for full structured updates.",
		"- Use `rcarmo__plan__edit` (`action=edit`) for exact line replacements and `rcarmo__plan__write` (`action=write`) only for a full Markdown rewrite.",
		"- Keep at most one item in progress (`[-]`).",
		"- Report periodically on progress and next steps.",
		"",
		`${fence}markdown`,
		markdown,
		fence,
	].join("\n");
}

/** Static, prompt-cache-friendly system instructions for the `plan` section (never embeds mutable checklist text). */
export function buildPlanSystemInstructions(): string {
	return [
		"Sessions have a shared 3-state Plan checklist (`[ ]` pending, `[-]` in_progress, `[x]` completed) shown in the Plan pane and editable through Code Mode (`rcarmo__plan`).",
		"At most one item may be `[-]` (`in_progress`) at any time. Mutable checklist content is materialized into conversation context only when the checklist changes so prompt-cache prefixes stay intact.",
		'Prefer `rcarmo__plan__patch` (or `rcarmo__plan__plan` with `action: "patch"`) for multi-item `add | update | remove` changes by 1-based `index` or unique `match`, `rcarmo__plan__update` (`action: "update"`) for structured full-plan replacement, `rcarmo__plan__edit` (`action: "edit"`) for atomic text edits, and `rcarmo__plan__read` (`action: "read"`) to inspect the current checklist.',
	].join("\n");
}

/** Deterministic context snapshot string materialized into model context only when the checklist changes. */
export function renderPlanContextText(markdown: string): string {
	const trimmed = normalizeLineEndings(markdown).trim();
	return `Current session Plan checklist:\n\n${trimmed || "(empty)"}`;
}
