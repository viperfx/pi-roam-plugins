// Pure CSV/TSV delimiter auto-detection, RFC 4180 quoted-field parsing,
// type-aware column sorting, and substring row filtering (ported from PiClaw's data-viewer).

import { GRID_MAX_CELLS, GRID_MAX_COLUMNS, GRID_MAX_ROWS, gridLimit } from "./grid-limits.ts";

export type DelimiterChar = "," | ";" | "\t" | "|";

export interface ParsedDelimitedGrid {
	readonly delimiter: DelimiterChar;
	readonly headers: readonly string[];
	readonly rows: readonly (readonly string[])[];
}

export type SortDirection = "asc" | "desc";

export interface GridSortState {
	readonly column: number;
	readonly direction: SortDirection;
}

export interface HighlightSegment {
	readonly text: string;
	readonly match: boolean;
}

/** Auto-detects the delimiter for delimited text (`.tsv` forces `\t`; otherwise scores `,`, `;`, `\t`, `|`). */
export function detectDelimiter(text: string, filename = ""): DelimiterChar {
	if (filename.toLowerCase().endsWith(".tsv")) {
		return "\t";
	}
	const sampleLines: string[] = [];
	let start = text.startsWith("\uFEFF") ? 1 : 0;
	const end = Math.min(text.length, 64 * 1024);
	for (let i = start; i < end && sampleLines.length < 12; i += 1) {
		if (text[i] !== "\n" && text[i] !== "\r") continue;
		if (i > start) sampleLines.push(text.slice(start, i));
		start = i + 1;
	}
	if (sampleLines.length < 12 && start < end) sampleLines.push(text.slice(start, end));

	const candidates: readonly DelimiterChar[] = [",", ";", "\t", "|"];
	let best: DelimiterChar = ",";
	let bestScore = -1;

	for (const delim of candidates) {
		const counts = sampleLines.map((line) => countUnquotedFields(line, delim)).filter((c) => c > 1);
		if (counts.length === 0) continue;
		const minCount = Math.min(...counts);
		const maxCount = Math.max(...counts);
		const score = counts.length * 100 + minCount - (maxCount - minCount) * 10;
		if (score > bestScore) {
			best = delim;
			bestScore = score;
		}
	}
	return best;
}

function countUnquotedFields(line: string, delimiter: string): number {
	let count = 1;
	let inQuotes = false;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (inQuotes) {
			if (ch === '"') {
				if (line[i + 1] === '"') i += 1;
				else inQuotes = false;
			}
			continue;
		}
		if (ch === '"') {
			inQuotes = true;
		} else if (ch === delimiter) {
			count += 1;
		}
	}
	return count;
}

/** RFC 4180 state-machine parser handling quoted newlines and escaped double quotes (`""`). */
export function parseDelimitedRows(rawText: string, delimiter: string): string[][] {
	const text = rawText.replace(/^\uFEFF/, "");
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let inQuotes = false;

	let cellCount = 0;
	const addCell = () => {
		if (++cellCount > GRID_MAX_CELLS || row.length >= GRID_MAX_COLUMNS)
			gridLimit("delimited text exceeds 250,000 cells or 1,024 columns");
		row.push(cell);
		cell = "";
	};
	const addRow = () => {
		if (rows.length >= GRID_MAX_ROWS) gridLimit("delimited text exceeds 100,000 rows");
		addCell();
		rows.push(row);
		row = [];
	};

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					cell += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				cell += ch;
			}
			continue;
		}
		if (ch === '"') {
			inQuotes = true;
			continue;
		}
		if (ch === delimiter) {
			addCell();
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			addRow();
			if (ch === "\r" && text[i + 1] === "\n") i += 1;
			continue;
		}
		cell += ch;
	}

	if (cell.length > 0 || row.length > 0) addRow();

	return rows;
}

/** Parses delimited text into normalized headers and ragged data rows. */
export function parseCsvGrid(text: string, filename = ""): ParsedDelimitedGrid {
	const delimiter = detectDelimiter(text, filename);
	const nonEmpty = parseDelimitedRows(text, delimiter).filter((r) => r.some((c) => c.length > 0));
	if (nonEmpty.length === 0) {
		return { delimiter, headers: [], rows: [] };
	}

	const maxCols = nonEmpty.reduce((m, r) => Math.max(m, r.length), 0);
	const headers: string[] = [];
	const rawHeader = nonEmpty[0]!;
	for (let c = 0; c < maxCols; c += 1) {
		const trimmed = (rawHeader[c] ?? "").trim();
		headers.push(trimmed || `Col ${c + 1}`);
	}

	return { delimiter, headers, rows: nonEmpty.slice(1) };
}

const NUMERIC_CLEAN_RE = /^[$€£¥]?\s*-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?\s*%?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?)?/;
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function parseComparableNumber(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (!trimmed || !NUMERIC_CLEAN_RE.test(trimmed)) return undefined;
	const isPercent = trimmed.endsWith("%");
	const normalized = trimmed
		.replace(/^[$€£¥]\s*/, "")
		.replace(/%$/, "")
		.replaceAll(",", "")
		.trim();
	const value = Number(normalized);
	if (Number.isNaN(value)) return undefined;
	return isPercent ? value / 100 : value;
}

/** Compares two tabular cell values (empty cells always sort last regardless of direction). */
export function compareGridValues(aRaw: string, bRaw: string, direction: SortDirection): number {
	const a = aRaw.trim();
	const b = bRaw.trim();
	if (a === "" && b === "") return 0;
	if (a === "") return 1;
	if (b === "") return -1;

	const sign = direction === "asc" ? 1 : -1;

	const numA = parseComparableNumber(a);
	const numB = parseComparableNumber(b);
	if (numA !== undefined && numB !== undefined) {
		return (numA - numB) * sign;
	}

	if (ISO_DATE_RE.test(a) && ISO_DATE_RE.test(b)) {
		const timeA = Date.parse(a);
		const timeB = Date.parse(b);
		if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) {
			return (timeA - timeB) * sign;
		}
	}

	return COLLATOR.compare(a, b) * sign;
}

export interface IndexedGridRow {
	readonly sourceRowNumber: number;
	readonly cells: readonly string[];
}

/** Filters and optionally sorts rows while preserving 1-based source row numbers. */
export function filterAndSortGridRows(
	rows: readonly (readonly string[])[],
	query: string,
	sort: GridSortState | undefined,
): IndexedGridRow[] {
	const q = query.trim().toLowerCase();
	const matched: IndexedGridRow[] = [];
	for (let i = 0; i < rows.length; i += 1) {
		const cells = rows[i]!;
		if (q) {
			let hit = false;
			for (let c = 0; c < cells.length; c += 1) {
				if ((cells[c] ?? "").toLowerCase().includes(q)) {
					hit = true;
					break;
				}
			}
			if (!hit) continue;
		}
		matched.push({ sourceRowNumber: i + 1, cells });
	}

	if (!sort) return matched;

	return matched.slice().sort((left, right) => {
		const cmp = compareGridValues(left.cells[sort.column] ?? "", right.cells[sort.column] ?? "", sort.direction);
		return cmp !== 0 ? cmp : left.sourceRowNumber - right.sourceRowNumber;
	});
}

/** Splits cell text into matched/unmatched segments for safe React rendering without `innerHTML`. */
export function splitSearchHighlights(text: string, query: string): readonly HighlightSegment[] {
	const q = query.trim();
	if (!q || !text) return [{ text, match: false }];
	const lowerText = text.toLowerCase();
	const lowerQuery = q.toLowerCase();
	const segments: HighlightSegment[] = [];
	let cursor = 0;
	let index = lowerText.indexOf(lowerQuery);
	while (index >= 0) {
		if (index > cursor) {
			segments.push({ text: text.slice(cursor, index), match: false });
		}
		segments.push({ text: text.slice(index, index + q.length), match: true });
		cursor = index + q.length;
		index = lowerText.indexOf(lowerQuery, cursor);
	}
	if (cursor < text.length) {
		segments.push({ text: text.slice(cursor), match: false });
	}
	return segments.length > 0 ? segments : [{ text, match: false }];
}

export function delimiterLabel(delimiter: DelimiterChar): string {
	switch (delimiter) {
		case "\t":
			return "TSV";
		case ";":
			return "CSV (;)";
		case "|":
			return "Pipe (|)";
		default:
			return "CSV";
	}
}
