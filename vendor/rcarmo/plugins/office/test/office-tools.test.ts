import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import * as XLSX from "@e965/xlsx";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { FileTypes } from "@earendil-works/pi-roam/v1/files";
import {
	builtInPlugin,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	CODEMODE_TOOL_NAME,
	fauxAssistantMessage,
	fauxToolCall,
	NodeExecutionEnv,
} from "@earendil-works/pi-roam/v1/worker";
import { strToU8, unzipSync, zipSync } from "fflate";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { resolveWriteTarget } from "../../../shared/write-target/worker.ts";
import { readBoundedResponseBytes, readCanonicalPackage, readPackage } from "../archive.ts";
import { encodeOfficeShowSpot, OFFICE_MAX_READ_BYTES } from "../contract.ts";
import { officePaneRoute } from "../contract.web.ts";
import {
	compareGridValues,
	detectDelimiter,
	filterAndSortGridRows,
	parseCsvGrid,
	splitSearchHighlights,
} from "../csv-grid.ts";
import { sanitizeCssForShadowSheet, sanitizeSafeHref, sanitizeSafeImageSrc } from "../dom-sanitize.ts";
import { checkWorkbookGrid, GRID_MAX_CELLS, GRID_MAX_COLUMNS, GRID_MAX_ROWS } from "../grid-limits.ts";
import { generateDocxBytes, generateXlsxBytes, readOfficeDocument } from "../office-codec.ts";

import { readOfficeWorkbook } from "../spreadsheet.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

it("creates a stored ZIP of the verified entries for third-party parsers", () => {
	const files = {
		"docProps/core.xml": strToU8("metadata"),
		"word/media/échantillon.txt": strToU8("body ".repeat(40)),
	};
	const input = zipSync(files, { level: 6 });
	const canonical = readCanonicalPackage(input);
	assert.notDeepEqual(canonical.bytes, input);
	assert.deepEqual({ ...canonical.entries }, files);
	assert.deepEqual({ ...unzipSync(canonical.bytes) }, files);
	const local = new DataView(canonical.bytes.buffer, canonical.bytes.byteOffset, canonical.bytes.byteLength);
	for (let at = 0; local.getUint32(at, true) === 0x04034b50; ) {
		assert.equal(local.getUint16(at + 6, true) & 8, 0, "no data descriptor");
		assert.equal(local.getUint16(at + 8, true), 0, "stored entry");
		at += 30 + local.getUint16(at + 26, true) + local.getUint16(at + 28, true) + local.getUint32(at + 18, true);
	}
	const many = zipSync(Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [`part${i}`, new Uint8Array()])), {
		level: 0,
	});
	assert.throws(() => readCanonicalPackage(many), /4096 entries/);
});

it("refuses colliding Office ZIP part names", () => {
	const parts = { "notes/Team.txt": strToU8("meeting"), "notes/team.txt": strToU8("agenda") };
	assert.throws(() => readPackage(zipSync(parts)), /entry names are ambiguous after normalization/);
});

it("refuses packages whose local headers or streams expand beyond the central directory", () => {
	const big = zipSync({
		"xl/worksheets/sheet1.xml": new Uint8Array(1024 * 1024).fill(65),
		"docProps/core.xml": strToU8("<core/>"),
	});
	const findSignature = (bytes: Uint8Array, third: number, fourth: number) => {
		for (let i = 0; i + 4 <= bytes.length; i += 1)
			if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === third && bytes[i + 3] === fourth) return i;
		throw new Error("signature not found");
	};
	const central = findSignature(big, 1, 2);
	const tamper = (patch: (view: DataView) => void) => {
		const bytes = new Uint8Array(big);
		patch(new DataView(bytes.buffer));
		return bytes;
	};
	// Both headers lie consistently: only actually inflating catches this.
	assert.throws(
		() =>
			readPackage(
				tamper((view) => {
					view.setUint32(22, 100, true);
					view.setUint32(central + 24, 100, true);
				}),
			),
		/expands beyond its declared size/,
	);
	// Either header lying alone disagrees with the other.
	for (const offset of [22, central + 24])
		assert.throws(
			() => readPackage(tamper((view) => view.setUint32(offset, 100, true))),
			/disagrees with the central directory/,
		);
	// A CRC neither header can fake past the stream check.
	assert.throws(
		() =>
			readPackage(
				tamper((view) => {
					view.setUint32(14, 123, true);
					view.setUint32(central + 16, 123, true);
				}),
			),
		/CRC check/,
	);
	// Prepended data would let a local-header scanner see entries the central
	// directory never budgeted for.
	const prefixed = new Uint8Array(big.length + 4);
	prefixed.set([1, 2, 3, 4]);
	prefixed.set(big, 4);
	const prefixedView = new DataView(prefixed.buffer);
	// Shift the central directory and local offsets as a self-extracting
	// archive would, so only the local-chain check can refuse it.
	let entryAt = central + 4;
	for (let i = 0; i < 2; i += 1) {
		prefixedView.setUint32(entryAt + 42, prefixedView.getUint32(entryAt + 42, true) + 4, true);
		entryAt +=
			46 +
			prefixedView.getUint16(entryAt + 28, true) +
			prefixedView.getUint16(entryAt + 30, true) +
			prefixedView.getUint16(entryAt + 32, true);
	}
	prefixedView.setUint32(prefixed.length - 22 + 16, central + 4, true);
	assert.throws(() => readPackage(prefixed), /single chain/);
	// The untampered package still works.
	assert.equal(readPackage(big)["xl/worksheets/sheet1.xml"]?.byteLength, 1024 * 1024);
});

it("accepts a package written with data descriptors", () => {
	const body = strToU8("descriptor body ".repeat(64));
	const zip = zipSync({ "word/document.xml": body });
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const nameLength = view.getUint16(26, true);
	const extraLength = view.getUint16(28, true);
	const compressedSize = view.getUint32(18, true);
	const dataEnd = 30 + nameLength + extraLength + compressedSize;
	const crc = view.getUint32(14, true);
	// Rebuild with flag bit 3 set, local CRC/sizes zeroed, and a signed
	// descriptor after the data; shift the central directory accordingly.
	const descriptor = new Uint8Array(16);
	const descriptorView = new DataView(descriptor.buffer);
	descriptorView.setUint32(0, 0x08074b50, true);
	descriptorView.setUint32(4, crc, true);
	descriptorView.setUint32(8, compressedSize, true);
	descriptorView.setUint32(12, body.byteLength, true);
	const rebuilt = new Uint8Array(zip.length + descriptor.length);
	rebuilt.set(zip.subarray(0, dataEnd));
	rebuilt.set(descriptor, dataEnd);
	rebuilt.set(zip.subarray(dataEnd), dataEnd + descriptor.length);
	const rebuiltView = new DataView(rebuilt.buffer);
	rebuiltView.setUint16(6, view.getUint16(6, true) | 0x0008, true);
	rebuiltView.setUint32(14, 0, true);
	rebuiltView.setUint32(18, 0, true);
	rebuiltView.setUint32(22, 0, true);
	const central = dataEnd + descriptor.length;
	rebuiltView.setUint16(central + 8, view.getUint16(dataEnd + 8, true) | 0x0008, true);
	rebuiltView.setUint32(rebuilt.length - 22 + 16, central, true);
	assert.deepEqual(readPackage(rebuilt)["word/document.xml"], body);
});

it("streams the viewer download with a byte cap instead of buffering it whole", async () => {
	assert.equal(new TextDecoder().decode(await readBoundedResponseBytes(new Response("hello"), 1024)), "hello");
	// An honest oversized Content-Length is refused up front.
	await assert.rejects(
		readBoundedResponseBytes(new Response("hello", { headers: { "content-length": "99999" } }), 1024),
		/exceeds the 1024 byte limit/,
	);
	// A lying small Content-Length cannot smuggle an unbounded stream past:
	// the reader counts decoded bytes and cancels once over the cap.
	let cancelled = false;
	const endless = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new Uint8Array(600));
		},
		cancel() {
			cancelled = true;
		},
	});
	await assert.rejects(
		readBoundedResponseBytes(new Response(endless, { headers: { "content-length": "10" } }), 1024),
		/exceeds the 1024 byte limit/,
	);
	assert.equal(cancelled, true);
});

it("refuses Office writes through final-component and escaping parent symlinks", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "office-write-target-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	const inside = join(root, "inside");
	const outside = join(root, "outside");
	await mkdir(inside);
	await mkdir(outside);
	await writeFile(join(outside, "victim.xlsx"), "original");
	await symlink(join(outside, "victim.xlsx"), join(inside, "link.xlsx"));
	await symlink(join(outside, "missing.xlsx"), join(inside, "dangling.xlsx"));
	await symlink(outside, join(inside, "escape"));
	const env = new NodeExecutionEnv({ cwd: inside });

	// Final-component links are refused whether or not the target exists.
	await assert.rejects(
		resolveWriteTarget(env, join(inside, "link.xlsx"), true, context),
		/symbolic link, not a regular file/,
	);
	await assert.rejects(
		resolveWriteTarget(env, join(inside, "dangling.xlsx"), true, context),
		/symbolic link, not a regular file/,
	);
	// A directory link inside the working folder must not redirect the write
	// (or the mkdir for a nested path) outside it.
	await assert.rejects(
		resolveWriteTarget(env, join(inside, "escape", "new.xlsx"), undefined, context),
		/escapes the working folder/,
	);
	await assert.rejects(
		resolveWriteTarget(env, join(inside, "escape", "sub", "new.xlsx"), undefined, context),
		/escapes the working folder/,
	);
	await assert.rejects(readFile(join(outside, "sub", "new.xlsx")), /ENOENT/);
	assert.equal(await readFile(join(outside, "victim.xlsx"), "utf8"), "original");

	// Normal writes still work: nested creation, then overwrite of a regular
	// file only when asked.
	const nested = await resolveWriteTarget(env, join(inside, "reports", "q1", "budget.xlsx"), undefined, context);
	await env.writeFile(nested, "one", context);
	await assert.rejects(
		resolveWriteTarget(env, join(inside, "reports", "q1", "budget.xlsx"), undefined, context),
		/already exists/,
	);
	const again = await resolveWriteTarget(env, join(inside, "reports", "q1", "budget.xlsx"), true, context);
	await env.writeFile(again, "two", context);
	assert.equal(await readFile(join(inside, "reports", "q1", "budget.xlsx"), "utf8"), "two");
	// An explicitly named path outside the working folder is canonicalised,
	// not refused.
	const outsideTarget = await resolveWriteTarget(env, join(outside, "direct.xlsx"), undefined, context);
	await env.writeFile(outsideTarget, "direct", context);
	assert.equal(await readFile(join(outside, "direct.xlsx"), "utf8"), "direct");
});

function buildSyntheticPptx(): Uint8Array {
	const slide1 = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Q4 Architecture Review</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr>
      <p:txBody>
        <a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:rPr b="1"/><a:t>Zero-trust</a:t></a:r><a:r><a:t> worker boundary</a:t></a:r></a:p>
      </p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

	const notes1 = `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>Highlight ShadowRoot style isolation.</a:t></a:r></a:p>
    <a:p><a:r><a:t>1</a:t></a:r></a:p>
  </p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`;

	const slide2 = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Latency Metrics</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <a:tbl>
      <a:tr><a:tc><a:t>Service</a:t></a:tc><a:tc><a:t>P95</a:t></a:tc></a:tr>
      <a:tr><a:tc><a:t>Gateway</a:t></a:tc><a:tc><a:t>12ms</a:t></a:tc></a:tr>
    </a:tbl>
  </p:spTree></p:cSld>
</p:sld>`;

	return zipSync({
		"ppt/slides/slide1.xml": strToU8(slide1),
		"ppt/slides/slide2.xml": strToU8(slide2),
		"ppt/notesSlides/notesSlide1.xml": strToU8(notes1),
		"docProps/core.xml": strToU8(
			'<cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Q4 Deck</dc:title><dc:creator>Ada</dc:creator></cp:coreProperties>',
		),
		"docProps/app.xml": strToU8("<Properties><Slides>2</Slides></Properties>"),
	});
}

it("parses CSV/TSV delimiters, quoted multiline cells, type-aware column sorting, and search highlights", () => {
	assert.equal(detectDelimiter("a;b;c\n1;2;3\n4;5;6", "euro.csv"), ";");
	assert.equal(detectDelimiter("a,b,c\n1,2,3", "data.tsv"), "\t");

	const csv = [
		"Item,Revenue,Updated",
		'"Widget ""Pro""","$1,250.50",2026-12-01',
		'"Multi\nLine",$95.00,2026-12-20',
		"Empty,,2026-11-15",
	].join("\r\n");

	const grid = parseCsvGrid(csv, "sales.csv");
	assert.deepEqual(grid.headers, ["Item", "Revenue", "Updated"]);
	assert.equal(grid.rows.length, 3);
	assert.equal(grid.rows[0]?.[0], 'Widget "Pro"');
	assert.equal(grid.rows[1]?.[0], "Multi\nLine");

	// Numeric currency sort puts $95 before $1,250.50, and empty cells last
	const ascByRev = filterAndSortGridRows(grid.rows, "", { column: 1, direction: "asc" });
	assert.deepEqual(
		ascByRev.map((r) => r.sourceRowNumber),
		[2, 1, 3],
	);

	const descByRev = filterAndSortGridRows(grid.rows, "", { column: 1, direction: "desc" });
	assert.deepEqual(
		descByRev.map((r) => r.sourceRowNumber),
		[1, 2, 3],
	);

	// ISO date sort
	const ascByDate = filterAndSortGridRows(grid.rows, "", { column: 2, direction: "asc" });
	assert.deepEqual(
		ascByDate.map((r) => r.sourceRowNumber),
		[3, 1, 2],
	);

	assert.ok(compareGridValues("item 2", "item 10", "asc") < 0, "natural numeric collation");

	const spans = splitSearchHighlights("Widget Pro Widget", "widget");
	assert.equal(spans.filter((s) => s.match).length, 2);
});

it("keeps ragged delimited data sparse and stops at row, column and cell limits", () => {
	const ragged = parseCsvGrid("Name\tTeam\tRole\nGrace\nAda\tResearch", "staff.tsv");
	assert.deepEqual(ragged.headers, ["Name", "Team", "Role"]);
	assert.deepEqual(ragged.rows, [["Grace"], ["Ada", "Research"]]);
	assert.match(readOfficeDocument(strToU8("Name\tTeam\tRole\nGrace"), "staff.tsv").markdown, /\n\| Grace \|$/);
	assert.equal(parseCsvGrid("name\n".repeat(GRID_MAX_ROWS), "names.csv").rows.length, GRID_MAX_ROWS - 1);
	assert.throws(() => parseCsvGrid("name\n".repeat(GRID_MAX_ROWS + 1), "names.csv"), /100,000 rows/);
	assert.throws(() => parseCsvGrid(`${"name\t".repeat(GRID_MAX_COLUMNS)}name`, "names.tsv"), /1,024 columns/);
	const row = `${"note\t".repeat(999)}done\n`;
	assert.throws(() => parseCsvGrid(row.repeat(GRID_MAX_CELLS / 1000 + 1), "notes.tsv"), /250,000 cells/);
});

it("validates worksheet dimensions and aggregate merge work before materializing grids", () => {
	const book = (sheet: XLSX.WorkSheet): XLSX.WorkBook => ({ SheetNames: ["Notes"], Sheets: { Notes: sheet } });
	assert.doesNotThrow(() => checkWorkbookGrid(book({ "!ref": "XFC1048575:XFD1048576" })));
	assert.throws(() => checkWorkbookGrid(book({ "!ref": "A1:Z10000" })), /worksheet range exceeds/);
	assert.throws(
		() =>
			checkWorkbookGrid(
				book({
					"!ref": "A1",
					"!merges": [XLSX.utils.decode_range("A1:Z5000"), XLSX.utils.decode_range("A5001:Z10000")],
				}),
			),
		/workbook merges exceed/,
	);
	assert.throws(
		() =>
			checkWorkbookGrid({
				SheetNames: ["January", "February"],
				Sheets: { January: { "!ref": "A1:Z5000" }, February: { "!ref": "A1:Z5000" } },
			}),
		/workbook ranges exceed/,
	);
});

it("dispatches standard spreadsheet files by their named format", () => {
	const workbook = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["Workplan"], ["Next steps"]]), "Agenda");
	const bytes = (bookType: "xlsx" | "ods" | "biff5") =>
		new Uint8Array(XLSX.write(workbook, { type: "array", bookType }) as ArrayBuffer);
	assert.match(readOfficeDocument(bytes("biff5"), "plan.xls").markdown, /Next steps/);
	assert.throws(() => readOfficeDocument(bytes("ods"), "plan.xlsx"), /alternate workbook format/);
	assert.throws(() => readOfficeDocument(bytes("xlsx"), "plan.ods"), /alternate workbook format/);
	assert.throws(() => readOfficeDocument(bytes("xlsx"), "plan.xls"), /expected a legacy OLE2/i);
	const sparse = XLSX.utils.aoa_to_sheet([["January"]]);
	XLSX.utils.sheet_add_aoa(sparse, [["December"]], { origin: "A100001" });
	const plan = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(plan, sparse, "Schedule");
	const large = new Uint8Array(XLSX.write(plan, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
	assert.throws(() => readOfficeDocument(large, "plan.xlsx"), /worksheet range exceeds/);
});

function odsWorkbook(rows: number, columns: number, textValue = "Ready", numberFormat?: string) {
	const office = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
	const table = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
	const text = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
	const number = "urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0";
	const style = "urn:oasis:names:tc:opendocument:xmlns:style:1.0";
	const manifest = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0";
	const mime = "application/vnd.oasis.opendocument.spreadsheet";
	const styles =
		numberFormat === undefined
			? ""
			: `<office:automatic-styles><number:number-style style:name="N1">${numberFormat}</number:number-style><style:style style:name="ce1" style:family="table-cell" style:data-style-name="N1"/></office:automatic-styles>`;
	const cell =
		numberFormat === undefined
			? `office:value-type="string"`
			: `table:style-name="ce1" office:value-type="float" office:value="12"`;
	return zipSync({
		mimetype: strToU8(mime),
		"META-INF/manifest.xml": strToU8(
			`<manifest:manifest xmlns:manifest="${manifest}"><manifest:file-entry manifest:full-path="/" manifest:media-type="${mime}"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`,
		),
		"content.xml": strToU8(
			`<office:document-content xmlns:office='${office}' xmlns:table='${table}' xmlns:text='${text}' xmlns:number='${number}' xmlns:style='${style}'>${styles}<office:body><office:spreadsheet><table:table table:name='Roster'><table:table-row table:number-rows-repeated='${rows}'><table:table-cell table:number-columns-repeated='${columns}' ${cell}><text:p>${textValue}</text:p></table:table-cell><table:table-cell office:value-type='string'><text:p>Done</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
		),
	});
}

it("checks the work of ordinary ODS row and cell repeats before reading the workbook", () => {
	const repeated = readOfficeDocument(odsWorkbook(2, 2), "roster.ods");
	assert.deepEqual(repeated.sheetNames, ["Roster"]);
	assert.equal(repeated.markdown.match(/\| Ready \| Ready \| Done \|/g)?.length, 2);
	assert.throws(
		() => readOfficeDocument(odsWorkbook(501, 500), "roster.ods"),
		/ODS expands beyond 250,000 cell records/,
	);
	assert.throws(
		() => readOfficeDocument(odsWorkbook(100, 100, "Review notes. ".repeat(150)), "roster.ods"),
		/ODS repeated cell text and metadata/,
	);
});

it("bounds ODS number format lengths and budgets formats referenced by repeated cells", () => {
	const scientific = `<number:scientific-number number:decimal-places="2" number:min-exponent-digits="2"/>`;
	const { workbook } = readOfficeWorkbook(odsWorkbook(2, 2, "12", scientific), "ods");
	assert.match(workbook.Sheets.Roster?.A1.z ?? "", /E0{2}/);
	for (const [element, attribute] of [
		["scientific-number", "min-exponent-digits"],
		["fraction", "min-numerator-digits"],
		["fraction", "min-denominator-digits"],
	]) {
		const format = `<number:${element} number:${attribute}="1025"/>`;
		assert.throws(
			() => readOfficeWorkbook(odsWorkbook(2, 2, "12", format), "ods"),
			/ODS number format length is out of bounds/,
		);
	}
	const longLabel = `<number:number number:min-integer-digits="1"/><number:text>${" project status ".repeat(150)}</number:text>`;
	assert.throws(
		() => readOfficeWorkbook(odsWorkbook(100, 50, "12", longLabel), "ods"),
		/ODS repeated cell text and metadata/,
	);
});

function formulaWorkbook(rows: number, shared?: string, sharedRows = rows) {
	const entries = unzipSync(generateXlsxBytes({ sheets: [{ name: "Budget", rows: [[2]] }] }).bytes);
	const rowsXml: string[] = [];
	for (let row = 1; row <= rows; row += 1) {
		const formula =
			shared === undefined
				? `<f t="array" ref="B${row}:C${row}">A${row}*2</f>`
				: row === 1
					? `<f t="shared" si="0" ref="B1:B${sharedRows}">${shared}</f>`
					: row <= sharedRows
						? `<f t="shared" si="0"/>`
						: `<f>A${row}*2</f>`;
		rowsXml.push(
			`<row r="${row}"><c r="A${row}"><v>2</v></c><c r="B${row}">${formula}<v>4</v></c><c r="C${row}"><v>4</v></c></row>`,
		);
	}
	entries["xl/worksheets/sheet1.xml"] = strToU8(
		`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C${rows}"/><sheetData>${rowsXml.join("")}</sheetData></worksheet>`,
	);
	return zipSync(entries);
}

it("reads ordinary XLSX shared and array formulas within the formula work budget", () => {
	const shared = readOfficeWorkbook(formulaWorkbook(2, "A1*2"), "xlsx").workbook.Sheets.Budget;
	assert.equal(shared?.B1.f, "A1*2");
	assert.equal(shared?.B2.f, "A2*2");
	const array = readOfficeWorkbook(formulaWorkbook(2), "xlsx").workbook.Sheets.Budget;
	assert.equal(array?.B1.f, "A1*2");
	assert.equal(array?.C1.F, "B1:C1");
});

it("budgets shared formulas only for their own followers", () => {
	const formula = `SUM(${Array.from({ length: 125 }, () => "A1").join(",")})`;
	const { workbook } = readOfficeWorkbook(formulaWorkbook(4000, formula, 2), "xlsx");
	assert.equal(workbook.Sheets.Budget?.B1.f, formula);
	assert.equal(workbook.Sheets.Budget?.B2.f, formula.replaceAll("A1", "A2"));
	assert.equal(workbook.Sheets.Budget?.B4000.f, "A4000*2");
});

it("retains cached data-table values and accepts conditional formatting extensions", () => {
	const entries = unzipSync(
		generateXlsxBytes({
			sheets: [
				{
					name: "Budget",
					rows: [
						[2, 4],
						[3, 6],
					],
				},
			],
		}).bytes,
	);
	entries["xl/worksheets/sheet1.xml"] = strToU8(
		`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1"><v>2</v></c><c r="B1"><f t="dataTable" ref="B1:B2" r1="A1"/><v>4</v></c></row><row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>6</v></c></row></sheetData><extLst><ext uri="{78C0D931-6437-407D-A8EE-F0AAD7539E65}"><x14:conditionalFormattings><x14:conditionalFormatting><x14:cfRule type="expression" priority="1" id="{00000000-0000-0000-0000-000000000001}"><xm:f>A1&gt;1</xm:f></x14:cfRule><xm:sqref>A1</xm:sqref></x14:conditionalFormatting></x14:conditionalFormattings></ext></extLst></worksheet>`,
	);
	const { workbook } = readOfficeWorkbook(zipSync(entries), "xlsx");
	assert.equal(workbook.Sheets.Budget?.B1.v, 4);
	assert.equal(workbook.Sheets.Budget?.B2.v, 6);
});

it("refuses oversized ordinary XLSX formula sheets before SheetJS expansion", () => {
	const longSum = `SUM(${Array.from({ length: 125 }, () => "A1").join(",")})`;
	assert.throws(
		() => readOfficeWorkbook(formulaWorkbook(4000, longSum), "xlsx"),
		/XLSX shared formula expansion exceeds/,
	);
	assert.throws(() => readOfficeWorkbook(formulaWorkbook(1100), "xlsx"), /XLSX array formula lookup work exceeds/);
});

it("sanitizes unsafe URLs and ShadowRoot CSS rules", () => {
	assert.equal(sanitizeSafeHref("javascript:alert(1)"), undefined);
	assert.equal(sanitizeSafeHref("data:text/html,<script>alert(1)</script>"), undefined);
	assert.equal(sanitizeSafeHref("https://pi.dev/docs"), "https://pi.dev/docs");
	assert.equal(sanitizeSafeHref("#section-2"), "#section-2");

	assert.equal(sanitizeSafeImageSrc("https://evil.example/pixel.png"), undefined);
	assert.equal(sanitizeSafeImageSrc("data:image/svg+xml;base64,PHN2Zz4="), undefined);
	assert.equal(sanitizeSafeImageSrc("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");

	const dirtyCss = `
		@import url("https://evil.example/steal.css");
		.docx { background: url("https://evil.example/beacon.gif"); width: expression(alert(1)); }
		.bullet { background: url("data:image/png;base64,iVBORw0KGgo="); }
	`;
	const cleanCss = sanitizeCssForShadowSheet(dirtyCss);
	assert.doesNotMatch(cleanCss, /@import/i);
	assert.doesNotMatch(cleanCss, /evil\.example/);
	assert.doesNotMatch(cleanCss, /expression\s*\(/i);
	assert.match(cleanCss, /data:image\/png;base64,iVBORw0KGgo=/);
});

it("reads Office packages, legacy XLS, and delimited text", () => {
	// 1. DOCX write -> read round-trip
	const mdDoc = [
		"# Quarterly Summary",
		"",
		"Prepared with **bold**, *italic*, `inline_code`, and [Pi Roam](https://pi.dev).",
		"",
		"- First bullet",
		"  - Nested bullet",
		"1. First step",
		"",
		"| Metric | Value |",
		"| --- | --- |",
		"| Cache hit | 94% |",
	].join("\n");

	const docxBytes = generateDocxBytes({ markdown: mdDoc, title: "Quarterly Summary" });
	const readDocx = readOfficeDocument(docxBytes, "/workspace/summary.docx");
	assert.equal(readDocx.format, "docx");
	assert.equal(readDocx.metadata?.title, "Quarterly Summary");
	assert.match(readDocx.markdown, /# Quarterly Summary/);
	assert.match(readDocx.markdown, /\*\*bold\*\*/);
	assert.match(readDocx.markdown, /\*italic\*/);
	assert.match(readDocx.markdown, /`inline_code`/);
	assert.match(readDocx.markdown, /\[Pi Roam\]\(https:\/\/pi\.dev\)/);
	assert.match(readDocx.markdown, /- First bullet/);
	assert.match(readDocx.markdown, /1\. First step/);
	assert.match(readDocx.markdown, /\| Cache hit \| 94% \|/);

	// 2. XLSX write (sheets + long/duplicate sheet names) -> read round-trip
	const xlsxBuilt = generateXlsxBytes({
		sheets: [
			{
				name: "Revenue / Forecast [2026] Extended Sheet Name",
				rows: [
					["Region", "Q1", "Q2"],
					["EMEA", 1200, 1450],
				],
			},
			{
				name: "Revenue / Forecast [2026] Extended Sheet Name",
				rows: [["Note"], ["Second tab"]],
			},
		],
	});
	assert.equal(xlsxBuilt.sheets.length, 2);
	assert.ok(xlsxBuilt.sheets[0]!.length <= 31);
	assert.notEqual(xlsxBuilt.sheets[0], xlsxBuilt.sheets[1]);

	const readXlsx = readOfficeDocument(xlsxBuilt.bytes, "/workspace/forecast.xlsx");
	assert.equal(readXlsx.format, "xlsx");
	assert.deepEqual(readXlsx.sheetNames, xlsxBuilt.sheets);
	assert.match(readXlsx.markdown, /\| EMEA \| 1200 \| 1450 \|/);

	// 3. ODS read via @e965/xlsx
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(
		wb,
		XLSX.utils.aoa_to_sheet([
			["Host", "Cores"],
			["ms-r1", 12],
		]),
		"Hardware",
	);
	const odsBytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "ods" }) as ArrayBuffer);
	const readOds = readOfficeDocument(odsBytes, "/workspace/hosts.ods");
	assert.equal(readOds.format, "ods");
	assert.match(readOds.markdown, /## Hardware/);
	assert.match(readOds.markdown, /\| ms-r1 \| 12 \|/);

	const xlsBytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "biff8" }) as ArrayBuffer);
	assert.match(readOfficeDocument(xlsBytes, "/workspace/hosts.xls").markdown, /\| ms-r1 \| 12 \|/);
	assert.match(readOfficeDocument(strToU8("Host,Cores\nms-r1,12"), "hosts.csv").markdown, /ms-r1/);
	assert.match(readOfficeDocument(strToU8("Host\tCores\nms-r1\t12"), "hosts.tsv").markdown, /ms-r1/);
	const odt = zipSync({
		"content.xml": strToU8(
			'<office:text xmlns:office="urn:office" xmlns:text="urn:text"><text:p>Meeting notes</text:p></office:text>',
		),
	});
	assert.equal(readOfficeDocument(odt, "notes.odt").markdown, "Meeting notes");
	const odp = zipSync({
		"content.xml": strToU8(
			'<draw:page xmlns:draw="urn:draw" xmlns:text="urn:text" draw:name="Agenda"><text:p>Planning</text:p></draw:page>',
		),
	});
	assert.match(readOfficeDocument(odp, "slides.odp").markdown, /Slide 1: Agenda[\s\S]*Planning/);

	// 4. PPTX read with slide titles, bullets, tables, and speaker notes
	const pptxBytes = buildSyntheticPptx();
	const readPptx = readOfficeDocument(pptxBytes, "/workspace/review.pptx");
	assert.equal(readPptx.format, "pptx");
	assert.equal(readPptx.slideCount, 2);
	assert.equal(readPptx.metadata?.title, "Q4 Deck");
	assert.match(readPptx.markdown, /## Slide 1: Q4 Architecture Review/);
	assert.match(readPptx.markdown, /- \*\*Zero-trust\*\* worker boundary/);
	assert.match(readPptx.markdown, /> \*\*Notes:\*\* Highlight ShadowRoot style isolation\./);
	assert.match(readPptx.markdown, /## Slide 2: Latency Metrics/);
	assert.match(readPptx.markdown, /\| Gateway \| 12ms \|/);

	// 5. Truncation & OLE2 rejection
	const truncated = readOfficeDocument(docxBytes, "/workspace/summary.docx", { maxChars: 40 });
	assert.equal(truncated.truncated, true);
	assert.match(truncated.markdown, /…\(truncated\)$/);

	const ole2Header = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
	assert.throws(() => readOfficeDocument(ole2Header, "/workspace/legacy.docx"), /Legacy OLE2/);

	// 6. Route round-trip
	const mach = ids.thing("dev-box", Machine);
	const spotStr = encodeOfficeShowSpot({ machine: mach, path: "/workspace/report.xlsx" });
	assert.deepEqual(officePaneRoute.parse([spotStr])?.value, { machine: mach, path: "/workspace/report.xlsx" });
});

it("exposes rcarmo__office__doc__* tools in Code Mode and registers Office FileTypes on the server", async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "office-isolated-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	const pluginDir = await stagePlugin(isolated, "office");
	await mkdir(join(pluginDir, "node_modules", "@e965"), { recursive: true });
	await cp(join(REPO_ROOT, "node_modules", "@e965", "xlsx"), join(pluginDir, "node_modules", "@e965", "xlsx"), {
		recursive: true,
	});
	for (const name of ["fflate", "saxes", "xmlchars"]) {
		await cp(join(REPO_ROOT, "node_modules", name), join(pluginDir, "node_modules", name), { recursive: true });
	}

	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const typesReg = await server.host.registry(FileTypes, context);
		assert.equal(
			typesReg.value.get("docx")?.value.type,
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		);
		assert.equal(typesReg.value.get("ods")?.value.type, "application/vnd.oasis.opendocument.spreadsheet");
		assert.equal(typesReg.value.get("tsv")?.value.type, "text/tab-separated-values");

		const harness = await testHarness(
			server,
			{
				plugins: [isolated, TEST_PLACES, builtInPlugin("environments")],
				settings: "agent thing",
			},
			context,
		);
		try {
			const oversized = join(server.home, "oversized.csv");
			const table = join(server.home, "table.tsv");
			const alias = join(server.home, "alias.tsv");
			await writeFile(oversized, "");
			await truncate(oversized, OFFICE_MAX_READ_BYTES + 1);
			await writeFile(table, "Key\tValue\nName\tGrace\n");
			await symlink(table, alias);
			const explicitMachine = ids.thing("local", Machine);
			let toolPayload = "";
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `
								const xlsx = await tools.rcarmo__office__doc__write_xlsx({
									path: "reports/budget.xlsx",
									markdown: "## Q1 Budget\\n| Team | Spend |\\n| --- | --- |\\n| Platform | 4200 |\\n"
								});
								const docx = await tools.rcarmo__office__doc__write_docx({
									path: "reports/memo.docx",
									title: "Platform Memo",
									markdown: "# Platform Memo\\n\\nApproved **budget** for Q1."
								});
								let defaultRefusals = 0;
								const replacement = { path: "reports/memo.docx", markdown: "Updated memo" };
								try {
									await tools.rcarmo__office__doc__write_xlsx({
										path: "reports/budget.xlsx",
										markdown: "| A | B |\\n| --- | --- |\\n| 1 | 2 |"
									});
								} catch (error) {
									if (String(error).includes("already exists")) defaultRefusals++;
								}
								try {
									await tools.rcarmo__office__doc__write_docx(replacement);
								} catch (error) {
									if (String(error).includes("already exists")) defaultRefusals++;
								}
								let overwriteRefused = false;
								try {
									await tools.rcarmo__office__doc__write_docx({
										path: "reports/memo.docx",
										markdown: "should fail",
										overwrite: false
									});
								} catch {
									overwriteRefused = true;
								}
								const readSheet = await tools.rcarmo__office__doc__read({ path: "reports/budget.xlsx" });
								const exported = await tools.rcarmo__office__doc__export_sheet({ path: xlsx.path, format: "json" });
								const csv = await tools.rcarmo__office__doc__export_sheet({ path: xlsx.path, sheet: "Q1 Budget", format: "csv" });
								let missingSheetRefused = false;
								try { await tools.rcarmo__office__doc__export_sheet({ path: xlsx.path, sheet: "Absent", format: "csv" }); }
								catch { missingSheetRefused = true; }
								const readMemo = await tools.rcarmo__office__doc__read({ path: "reports/memo.docx" });
								await tools.rcarmo__office__doc__write_docx({ ...replacement, overwrite: true });
								const updated = await tools.rcarmo__office__doc__read({ path: replacement.path });
								const readAlias = await tools.rcarmo__office__doc__read({ path: ${JSON.stringify(alias)} });
								let sizeRefused = false;
								try {
									await tools.rcarmo__office__doc__read({ path: ${JSON.stringify(oversized)} });
								} catch (error) { sizeRefused = String(error).includes("32 MiB Office read limit"); }
								const opened = await tools.rcarmo__office__doc__open({
									path: xlsx.path,
									machine: "${explicitMachine}"
								});
								const closed = await tools.rcarmo__office__doc__close({
									path: xlsx.path
								});
								return { xlsx, docx, defaultRefusals, overwriteRefused, readSheet, readMemo, updated, readAlias, sizeRefused, opened, closed, exported, csv, missingSheetRefused };
							`,
						}),
						{ stopReason: "toolUse" },
					),
				(req) => {
					toolPayload = JSON.stringify(req.messages.at(-1));
					return fauxAssistantMessage("Generated and verified Office documents.");
				},
			]);

			const turn = await harness.ask("Generate Q1 Office artifacts", context);
			assert.equal(turn.status, "done");
			const lastMsg = JSON.parse(toolPayload) as { content?: { text?: string }[] };
			const scriptJson = JSON.parse(lastMsg.content?.[1]?.text ?? "{}") as {
				xlsx: { path: string };
				updated: { markdown: string };
				readAlias: { markdown: string };
				sizeRefused: boolean;
				defaultRefusals: number;
				overwriteRefused: boolean;
				exported: { sheet: string; content: string };
				csv: { content: string };
				missingSheetRefused: boolean;
				readSheet: { markdown: string; sheetNames: string[] };
				readMemo: { markdown: string; metadata?: { title?: string } };
				opened: { opened: boolean };
				closed: { closed: boolean };
			};
			assert.equal(scriptJson.defaultRefusals, 2);
			assert.match(scriptJson.updated.markdown, /Updated memo/);
			assert.match(scriptJson.readAlias.markdown, /Grace/);
			assert.equal(scriptJson.sizeRefused, true);
			assert.equal(scriptJson.overwriteRefused, true);
			assert.deepEqual(scriptJson.readSheet.sheetNames, ["Q1 Budget"]);
			assert.match(scriptJson.readSheet.markdown, /4200/);
			assert.equal(scriptJson.exported.sheet, "Q1 Budget");
			assert.deepEqual(JSON.parse(scriptJson.exported.content), [
				["Team", "Spend"],
				["Platform", 4200],
			]);
			assert.match(scriptJson.csv.content, /Team,Spend\nPlatform,4200/);
			assert.equal(scriptJson.missingSheetRefused, true);
			assert.equal(scriptJson.readMemo.metadata?.title, "Platform Memo");
			assert.match(scriptJson.readMemo.markdown, /Approved \*\*budget\*\* for Q1\./);
			assert.equal(scriptJson.opened.opened, true);
			assert.equal(scriptJson.closed.closed, true);

			const _admin = await server.client(await owner(server, context), context);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});
