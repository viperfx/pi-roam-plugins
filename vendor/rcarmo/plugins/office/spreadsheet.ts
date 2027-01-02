import * as XLSX from "@e965/xlsx";
import type { OfficePackageEntries } from "./archive.ts";
import { OFFICE_MAX_READ_BYTES, type OFFICE_SHEET_EXTENSIONS } from "./contract.ts";
import { checkWorkbookGrid, GRID_MAX_CELLS, gridLimit, rangeArea } from "./grid-limits.ts";
import { readSheetPackage } from "./sheet-package.ts";

type SpreadsheetFormat = (typeof OFFICE_SHEET_EXTENSIONS)[number];
const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const OPTIONS = { type: "array", cellDates: true, cellNF: true, cellFormula: true } as const;

export function isLegacyOle2Container(bytes: Uint8Array): boolean {
	return OLE2_SIGNATURE.every((byte, i) => byte === bytes[i]);
}

function checkBiffHyperlinks(stream: Uint8Array): void {
	const data = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
	let cells = 0;
	for (let offset = 0; offset + 4 <= data.byteLength; ) {
		const type = data.getUint16(offset, true);
		const size = data.getUint16(offset + 2, true);
		const start = offset + 4;
		offset = start + size;
		if (offset > data.byteLength) throw new Error("Invalid legacy BIFF record size.");
		if (type === 0x002f) throw new Error("Encrypted XLS workbooks are not supported.");
		if (type !== 0x01b8 && type !== 0x0800) continue;
		const range = start + (type === 0x0800 ? 2 : 0);
		if (range + 8 > offset) throw new Error("Invalid legacy BIFF hyperlink range.");
		cells += rangeArea({
			s: { r: data.getUint16(range, true), c: data.getUint16(range + 4, true) },
			e: { r: data.getUint16(range + 2, true), c: data.getUint16(range + 6, true) },
		});
		if (cells > GRID_MAX_CELLS) gridLimit("XLS hyperlink ranges exceed 250,000 cells in total");
	}
}

function readLegacyXls(bytes: Uint8Array): XLSX.WorkBook {
	if (bytes.byteLength > OFFICE_MAX_READ_BYTES) throw new Error("Office document exceeds the 32 MiB limit.");
	if (!isLegacyOle2Container(bytes)) throw new Error("Expected a legacy OLE2 .xls workbook.");
	// Select the root BIFF stream explicitly. The generic compound-workbook
	// detector also recognizes encrypted packages and unrelated binary formats.
	const cfb: unknown = XLSX.CFB.read(bytes, { type: "buffer" });
	const entry = (XLSX.CFB.find(cfb, "/Workbook") ?? XLSX.CFB.find(cfb, "/Book")) as
		| { readonly content?: Uint8Array | number[]; readonly type?: number }
		| undefined;
	const stream = entry?.content;
	if (
		entry?.type !== 2 ||
		!stream ||
		stream.length < 8 ||
		stream.length > OFFICE_MAX_READ_BYTES ||
		stream[0] !== 0x09 ||
		(stream[1] !== 0x08 && stream[1] !== 0x04 && stream[1] !== 0x02 && stream[1] !== 0x00)
	)
		throw new Error("Expected a BIFF Workbook or Book stream in the OLE2 .xls file.");
	const biff = stream instanceof Uint8Array ? stream : Uint8Array.from(stream);
	checkBiffHyperlinks(biff);
	return XLSX.read(biff, OPTIONS);
}

export function readOfficeWorkbook(
	bytes: Uint8Array,
	format: SpreadsheetFormat,
): { readonly workbook: XLSX.WorkBook; readonly entries?: OfficePackageEntries } {
	if (format === "xls") {
		const workbook = readLegacyXls(bytes);
		checkWorkbookGrid(workbook);
		return { workbook };
	}
	const pkg = readSheetPackage(bytes, format);
	const workbook = XLSX.read(pkg.bytes, OPTIONS);
	if (workbook.bookType !== format) throw new Error(`Expected a ${format.toUpperCase()} workbook.`);
	checkWorkbookGrid(workbook);
	return { workbook, entries: pkg.entries };
}

/** Export stored cell values; never calculate formulae or resolve workbook links. */
export function exportOfficeSheet(
	workbook: XLSX.WorkBook,
	name: string | undefined,
	format: "csv" | "json",
	maxChars: number,
) {
	const sheet = name ?? workbook.SheetNames[0];
	const ws =
		sheet !== undefined && workbook.SheetNames.includes(sheet) && Object.hasOwn(workbook.Sheets, sheet)
			? workbook.Sheets[sheet]
			: undefined;
	if (sheet === undefined || !ws) throw new Error("Worksheet was not found. Use doc__read for sheet names.");
	const content =
		format === "csv"
			? XLSX.utils.sheet_to_csv(ws)
			: JSON.stringify(XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }));
	if (content.length > maxChars)
		throw new Error(`Worksheet export exceeds ${maxChars} characters; no partial export returned.`);
	return { sheet, format, content };
}
