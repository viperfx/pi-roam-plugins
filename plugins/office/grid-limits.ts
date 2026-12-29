import { type CellObject, type Range, utils, type WorkBook } from "@e965/xlsx";

export const GRID_MAX_ROWS = 100_000;
export const GRID_MAX_COLUMNS = 1_024;
export const GRID_MAX_CELLS = 250_000;
export const WORKBOOK_MAX_SHEETS = 128;
export const WORKBOOK_MAX_MERGES = 4_096;
export const LAST_SHEET_ROW = 1_048_575;
export const LAST_SHEET_COLUMN = 16_383;

export function gridLimit(detail: string): never {
	throw new Error(`Office grid resource limit: ${detail}.`);
}

/** Validate before using SheetJS's permissive address decoder. */
export function checkedRange(ref: string): Range {
	if (!/^[A-Z]{1,3}[1-9][0-9]{0,6}(?::[A-Z]{1,3}[1-9][0-9]{0,6})?$/.test(ref))
		throw new Error("Invalid Office worksheet range.");
	const range = utils.decode_range(ref);
	rangeArea(range);
	return range;
}

export function rangeArea(range: Range): number {
	const { s, e } = range;
	if (
		![s.r, s.c, e.r, e.c].every(Number.isSafeInteger) ||
		s.r < 0 ||
		s.c < 0 ||
		e.r < s.r ||
		e.c < s.c ||
		e.r > LAST_SHEET_ROW ||
		e.c > LAST_SHEET_COLUMN
	)
		throw new Error("Invalid Office worksheet range.");
	const rows = e.r - s.r + 1;
	const columns = e.c - s.c + 1;
	if (rows > GRID_MAX_ROWS || columns > GRID_MAX_COLUMNS || rows * columns > GRID_MAX_CELLS)
		gridLimit("worksheet range exceeds 100,000 rows, 1,024 columns or 250,000 cells");
	return rows * columns;
}

/** Both conversion and the browser build grids only from checked ranges and merges. */
export function checkWorkbookGrid(workbook: WorkBook): void {
	if (workbook.SheetNames.length > WORKBOOK_MAX_SHEETS) gridLimit("workbook exceeds 128 sheets");
	let cells = 0;
	let mergeCells = 0;
	let merges = 0;
	let cellRecords = 0;
	let textUnits = 0;
	for (const name of workbook.SheetNames) {
		if (!Object.hasOwn(workbook.Sheets, name)) continue;
		const ws = workbook.Sheets[name];
		if (!ws) continue;
		if (ws["!ref"]) cells += rangeArea(checkedRange(ws["!ref"]));
		if (cells > GRID_MAX_CELLS) gridLimit("workbook ranges exceed 250,000 cells in total");
		// These may be shared strings or repeated cell objects, so the byte
		// limit of the input does not bound the text a table or export renders.
		for (const key in ws) {
			if (key.startsWith("!") || !Object.hasOwn(ws, key)) continue;
			if (++cellRecords > GRID_MAX_CELLS) gridLimit("workbook exceeds 250,000 cell records");
			const cell = ws[key] as CellObject;
			textUnits += Math.max(typeof cell.v === "string" ? cell.v.length : 0, cell.w?.length ?? 0);
			textUnits += (cell.f?.length ?? 0) + (cell.l?.Target?.length ?? 0);
			for (const comment of cell.c ?? []) textUnits += (comment.t?.length ?? 0) + (comment.a?.length ?? 0);
			if (textUnits > 16 * 1024 * 1024) gridLimit("workbook cell text exceeds 16 Mi characters in total");
		}

		for (const merge of ws["!merges"] ?? []) {
			merges += 1;
			mergeCells += rangeArea(merge);
			if (merges > WORKBOOK_MAX_MERGES || mergeCells > GRID_MAX_CELLS)
				gridLimit("workbook merges exceed 4,096 regions or 250,000 cells in total");
		}
	}
}
