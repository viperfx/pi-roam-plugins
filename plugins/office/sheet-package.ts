import { strFromU8, strToU8 } from "fflate";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { type OfficePackageEntries, packVerifiedEntries, readPackage } from "./archive.ts";
import { OFFICE_MAX_READ_BYTES } from "./contract.ts";
import {
	checkedRange,
	GRID_MAX_CELLS,
	GRID_MAX_ROWS,
	gridLimit,
	LAST_SHEET_COLUMN,
	LAST_SHEET_ROW,
	rangeArea,
	WORKBOOK_MAX_SHEETS,
} from "./grid-limits.ts";

const CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/package/2006/relationships";
const SPREADSHEET_NS = new Set([
	"http://schemas.openxmlformats.org/spreadsheetml/2006/main",
	"http://purl.oclc.org/ooxml/spreadsheetml/main",
]);
const OFFICE_REL_TYPES = [
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships",
	"http://purl.oclc.org/ooxml/officeDocument/relationships",
];
const WORKBOOK_PART = "xl/workbook.xml";
const WORKBOOK_RELS = "xl/_rels/workbook.xml.rels";
const XLSX_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const ODS_MIME = "application/vnd.oasis.opendocument.spreadsheet";
const OD = "urn:oasis:names:tc:opendocument:xmlns:";
const MANIFEST = `${OD}manifest:1.0`;
const OFFICE = `${OD}office:1.0`;
const TABLE = `${OD}table:1.0`;
const TEXT = `${OD}text:1.0`;
const NUMBER = `${OD}datastyle:1.0`;
const STYLE = `${OD}style:1.0`;
const MAX_XML_TAGS = 1_000_000;
const MAX_ODS_EXPANDED_UNITS = 32 * 1024 * 1024;
const MAX_XLSX_SHEET_FORMULA_UNITS = 8 * 1024 * 1024;
const MAX_XLSX_ARRAY_CHECKS = 4_000_000;

function invalid(detail: string): never {
	throw new Error(`Invalid Office workbook: ${detail}.`);
}

function isTag(tag: SaxesTagNS | undefined, uri: string, local: string): boolean {
	return tag?.uri === uri && tag.local === local;
}

function required(entries: OfficePackageEntries, part: string): Uint8Array {
	const data = entries[part];
	if (!data?.byteLength) invalid(`missing ${part}`);
	return data;
}

function escapeXml(text: string): string {
	return text.replace(/[<>&"]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&quot;"));
}

interface XmlBudget {
	tags: number;
	bytes: number;
}
type Inspect = (tag: SaxesTagNS, parents: readonly SaxesTagNS[]) => void;
interface XmlObserver {
	close(tag: SaxesTagNS, units: number): void;
	text?(text: string): void;
}

/**
 * SheetJS uses permissive tag scanners. Hand them well-formed UTF-8 markup
 * with one quoting convention and escaped text, not comments, PIs or CDATA
 * that could be mistaken for workbook markup. The inspector sees that tree.
 */
function cleanXml(
	part: string,
	data: Uint8Array,
	budget: XmlBudget,
	inspect: Inspect,
	observer?: XmlObserver,
): Uint8Array {
	const parser = new SaxesParser({ xmlns: true });
	const stack: SaxesTagNS[] = [];
	const positions: number[] = [];
	const chunks: string[] = [];
	let chars = 0;
	const append = (value: string) => {
		chars += value.length;
		if (chars > OFFICE_MAX_READ_BYTES) gridLimit("normalized workbook XML exceeds 32 MiB per part");
		chunks.push(value);
	};
	parser.on("error", () => invalid(`malformed XML in ${part}`));
	parser.on("doctype", () => invalid(`document type declarations are not supported in ${part}`));
	parser.on("opentag", (tag) => {
		if (++budget.tags > MAX_XML_TAGS || stack.length >= 128) gridLimit("workbook XML is too complex");
		inspect(tag, stack);
		if (observer) positions.push(chars);
		let open = `<${tag.name}`;
		for (const attr of Object.values(tag.attributes)) open += ` ${attr.name}="${escapeXml(attr.value)}"`;
		append(open + (tag.isSelfClosing ? "/>" : ">"));
		stack.push(tag);
	});
	parser.on("closetag", (tag) => {
		stack.pop();
		if (!tag.isSelfClosing) append(`</${tag.name}>`);
		if (observer) observer.close(tag, chars - positions.pop()!);
	});
	const textNode = (text: string) => {
		observer?.text?.(text);
		append(escapeXml(text));
	};
	parser.on("text", textNode);
	parser.on("cdata", textNode);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		invalid(`expected UTF-8 in ${part}`);
	}
	parser.write(text).close();
	const xml = strToU8(chunks.join(""));
	budget.bytes += xml.byteLength;
	if (xml.byteLength > OFFICE_MAX_READ_BYTES || budget.bytes > 128 * 1024 * 1024)
		gridLimit("normalized workbook XML exceeds the package size limit");
	return xml;
}

function sheetJsAttributeKey(attr: SaxesTagNS["attributes"][string]): string {
	return (attr.prefix ? attr.local : attr.local.split("_")[0]!).toLowerCase();
}

/** Pinned SheetJS ignores attribute prefixes and adds lower-case keys. */
function parserAttr(tag: SaxesTagNS, local: string, uri = ""): string | undefined {
	let found: string | undefined;
	for (const attr of Object.values(tag.attributes)) {
		const key = sheetJsAttributeKey(attr);
		if (key !== local.toLowerCase()) continue;
		if (attr.local !== local || attr.uri !== uri || found !== undefined)
			invalid(`ambiguous ${local} attribute on ${tag.local}`);
		found = attr.value;
	}
	return found;
}

function checkZipNames(entries: OfficePackageEntries): void {
	const legacyKeys = new Set<string>();
	for (const name of Object.keys(entries)) {
		// SheetJS 0.20.3 reads filename bytes as single-byte characters, then
		// performs case-insensitive lookup. CFB's lookup also folds to upper case.
		const raw = strFromU8(strToU8(name), true).replace(/\/$/, "");
		const legacy = raw.toLowerCase();
		for (const key of [`l:${legacy}`, `u:${raw.toUpperCase()}`]) {
			if (legacyKeys.has(key)) invalid("ZIP part names are ambiguous for the workbook parser");
			legacyKeys.add(key);
		}
		if (legacy === "root entry" || legacy.startsWith("root entry/"))
			invalid("ZIP part names are ambiguous for the workbook parser");
		if (
			/^(?:objectdata\.xml|index\.xml(?:\.gz)?|index\/document\.iwa)$/.test(legacy) ||
			legacy.split("/").at(-1) === "index.zip"
		)
			invalid("unexpected alternate workbook format part");
	}
}

/** Count the work done by the pinned SheetJS worksheet formula parser. */
function xlsxFormulaBudget() {
	let rows = 0;
	let cells = 0;
	let arrayFormulas = 0;
	let sharedUnits = 0;
	let sheetData = false;
	let formulaSeen = false;
	let formula: { tag: SaxesTagNS; type: string | undefined; text: boolean; sharedId?: string } | undefined;
	const shared = new Map<string, number>();
	const bad = () => gridLimit("XLSX formula markup is unsupported or ambiguous");
	const worksheetTag = (tag: SaxesTagNS | undefined, local: string) =>
		tag?.local === local && SPREADSHEET_NS.has(tag.uri) && (!tag.prefix || /^\w+$/.test(tag.prefix));
	return {
		open(tag: SaxesTagNS, parents: readonly SaxesTagNS[]) {
			if (formula) bad(); // Formula bodies are text only.
			const parent = parents.at(-1);
			// These are the boundaries recognized by SheetJS's worksheet scanner.
			if (/^(?:\w+:)?sheetData\b/.test(tag.name)) {
				if (sheetData || !worksheetTag(tag, "sheetData") || parents.length !== 1) bad();
				sheetData = true;
			}
			if (/^(?:\w+:)?row$/.test(tag.name)) {
				if (!worksheetTag(tag, "row") || !worksheetTag(parent, "sheetData") || parents.length !== 2) bad();
				rows += 1;
			}
			if (/^(?:\w+:)?c$/.test(tag.name)) {
				if (!worksheetTag(tag, "c") || !worksheetTag(parent, "row") || parents.length !== 3) bad();
				cells += 1;
				formulaSeen = false;
				const ref = parserAttr(tag, "r");
				if (ref?.includes(":")) bad();
				if (ref !== undefined) checkedRange(ref);
			}
			// The cell parser receives only sheetData. Extension formulas in
			// other parts of the worksheet do not feed shared or array expansion.
			if (!worksheetTag(parents[1], "sheetData")) return;
			// The pinned reader's self-closing fallback matches unprefixed
			// f-prefix tags loosely. Give it only validated formula elements.
			const looseFollower = tag.isSelfClosing && tag.name.startsWith("f");
			if (!looseFollower && !/^(?:\w+:)?f\b/.test(tag.name) && tag.local !== "f") return;
			if (!worksheetTag(tag, "f") || !worksheetTag(parent, "c") || parents.length !== 4 || formulaSeen) bad();
			formulaSeen = true;
			const type = parserAttr(tag, "t");
			if (type !== undefined && !["normal", "array", "shared", "dataTable"].includes(type)) bad();
			for (const attr of Object.values(tag.attributes)) {
				// SheetJS recognizes formula type and array ref by substring, not XML identity.
				if (
					(attr.name !== "t" && attr.name.endsWith("t") && /^(?:array|shared)$/.test(attr.value)) ||
					(attr.name !== "ref" && attr.name.endsWith("ref"))
				)
					bad();
			}
			const ref = parserAttr(tag, "ref");
			if (ref !== undefined) checkedRange(ref);
			if (type === "array" && ref === undefined) bad();
			const id = parserAttr(tag, "si");
			if (type === "shared" && (id === undefined || !/^(?:0|[1-9][0-9]{0,5})$/.test(id))) bad();
			if (type !== "shared" && id !== undefined) bad();
			if (type === "shared") {
				const cellRef = parent && parserAttr(parent, "r");
				if (!cellRef) bad();
			}
			formula = { tag, type, text: false, sharedId: id };
		},
		text(text: string) {
			// SheetJS treats even whitespace as a non-empty formula body.
			if (formula && text.length > 0) formula.text = true;
		},
		close(tag: SaxesTagNS, units: number) {
			if (formula?.tag !== tag) return;
			if (formula.type === "shared") {
				const id = formula.sharedId!;
				const ref = parserAttr(tag, "ref");
				if (formula.text) {
					if (ref === undefined || shared.has(id)) bad();
					shared.set(id, units);
				} else {
					const masterUnits = shared.get(id);
					if (ref !== undefined || masterUnits === undefined) return bad();
					// Shifting a reference can lengthen it (e.g. A1 to XFD1048576).
					sharedUnits += 6 * masterUnits;
					if (sharedUnits > MAX_XLSX_SHEET_FORMULA_UNITS)
						gridLimit("XLSX shared formula expansion exceeds 8 Mi character units per sheet");
				}
			} else if (formula.type === "array") {
				if (!formula.text) bad();
				arrayFormulas += 1;
			}
			formula = undefined;
		},
		finish() {
			// The reader's loose split can examine a leading fragment per row as
			// well as each cell; charge them all even when only a few use formulas.
			const candidates = cells + rows + 1;
			const arrayChecks = arrayFormulas * candidates;
			if (arrayChecks > MAX_XLSX_ARRAY_CHECKS)
				gridLimit("XLSX array formula lookup work exceeds 4,000,000 checks per sheet");
			return { arrayChecks, sharedUnits };
		},
	};
}

function checkedXlsx(entries: OfficePackageEntries, budget: XmlBudget): OfficePackageEntries {
	const output: Record<string, Uint8Array> = Object.create(null);
	if (Object.keys(entries).some((name) => /^(?:meta-inf\/manifest\.xml|xl\/workbook\.bin)$/i.test(name)))
		invalid("unexpected alternate workbook format part");
	let main = false;
	const ct: string[] = [`<Types xmlns="${CONTENT_TYPES}">`];
	const seen = new Set<string>();
	cleanXml("[Content_Types].xml", required(entries, "[Content_Types].xml"), budget, (tag, parents) => {
		if (parents.length === 0 && isTag(tag, CONTENT_TYPES, "Types")) return;
		if (parents.length !== 1 || tag.uri !== CONTENT_TYPES || (tag.local !== "Default" && tag.local !== "Override"))
			invalid("expected XLSX content types");
		const attr = tag.local === "Default" ? "Extension" : "PartName";
		const key = parserAttr(tag, attr);
		const type = parserAttr(tag, "ContentType");
		if (!key || !type || !/^[\w.+/-]+$/.test(type)) invalid("invalid XLSX content type mapping");
		const normalized = `${tag.local}:${key.toLowerCase()}`;
		if (seen.has(normalized)) invalid("duplicate XLSX content type mapping");
		seen.add(normalized);
		if (tag.local === "Override") {
			if (!key.startsWith("/")) invalid("expected absolute XLSX part name");
			if (
				key.toLowerCase() === "/xl/workbook.xml" ||
				/(?:\.|\/)(?:sheet|template|addin)\.(?:binary\.)?(?:macroEnabled\.)?main(?:\+xml)?$/i.test(type)
			) {
				if (key !== "/xl/workbook.xml" || type !== XLSX_MAIN || main)
					invalid("expected a standard XLSX workbook part");
				main = true;
			}
		}
		ct.push(`<${tag.local} ${attr}="${escapeXml(key)}" ContentType="${type}"/>`);
	});
	if (!main) invalid("missing the standard XLSX workbook content type");
	output["[Content_Types].xml"] = strToU8(`${ct.join("")}</Types>`);
	required(entries, "xl/workbook.xml");
	required(entries, "_rels/.rels");
	let workbookLinks = 0;
	const sheets = new Set<string>();
	const relationships = new Map<string, { type: string; target: string; mode: string | undefined }>();
	const partRoots = new Map<string, SaxesTagNS>();
	required(entries, WORKBOOK_RELS);
	let cells = 0;
	let hyperlinkCells = 0;
	let totalArrayChecks = 0;
	let totalSharedUnits = 0;
	for (const [part, data] of Object.entries(entries)) {
		// No binary or nested document parts are needed by the spreadsheet reader.
		if (part === "[Content_Types].xml" || !/\.(?:xml|rels)$/i.test(part)) continue;
		let formulas: ReturnType<typeof xlsxFormulaBudget> | undefined;
		output[part] = cleanXml(
			part,
			data,
			budget,
			(tag, parents) => {
				if (parents.length === 0) {
					partRoots.set(part, tag);
					if (tag.local === "worksheet" || /^xl\/worksheets\/[^/]+\.xml$/i.test(part))
						formulas = xlsxFormulaBudget();
					if (part === WORKBOOK_PART && (tag.local !== "workbook" || !SPREADSHEET_NS.has(tag.uri)))
						invalid("expected XLSX workbook XML");
				}
				formulas?.open(tag, parents);
				if (part === WORKBOOK_RELS) {
					if (parents.length === 0 && isTag(tag, RELATIONSHIPS, "Relationships")) return;
					if (parents.length !== 1 || !isTag(tag, RELATIONSHIPS, "Relationship"))
						invalid("expected XLSX workbook relationships");
					const id = parserAttr(tag, "Id");
					const type = parserAttr(tag, "Type");
					const target = parserAttr(tag, "Target");
					const mode = parserAttr(tag, "TargetMode");
					if (!id || !type || !target || id in Object.prototype || relationships.has(id))
						invalid("ambiguous XLSX workbook relationships");
					relationships.set(id, { type, target, mode });
					return;
				}
				if (part === "_rels/.rels") {
					if (parents.length === 0 && !isTag(tag, RELATIONSHIPS, "Relationships"))
						invalid("expected XLSX package relationships");
					if (
						parents.length === 1 &&
						isTag(tag, RELATIONSHIPS, "Relationship") &&
						/^(?:http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships|http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships)\/officeDocument$/.test(
							tag.attributes.Type?.value ?? "",
						)
					) {
						if (
							!/^\/?xl\/workbook\.xml$/.test(tag.attributes.Target?.value ?? "") ||
							tag.attributes.TargetMode?.value === "External"
						)
							invalid("expected a relationship to the XLSX workbook part");
						workbookLinks += 1;
					}
				}
				if (part === WORKBOOK_PART && tag.local === "sheet") {
					const idAttr = Object.values(tag.attributes).find(
						(attr) => attr.local === "id" && OFFICE_REL_TYPES.includes(attr.uri),
					);
					const id = idAttr && parserAttr(tag, "id", idAttr.uri);
					if (
						!id ||
						parents.length !== 2 ||
						parents.at(-1)?.local !== "sheets" ||
						!SPREADSHEET_NS.has(tag.uri) ||
						sheets.has(id)
					)
						invalid("missing or ambiguous XLSX sheet relationship");
					sheets.add(id);
					if (sheets.size > WORKBOOK_MAX_SHEETS) gridLimit("workbook exceeds 128 sheets");
				}
				if (tag.local === "c" && parents.at(-1)?.local === "row" && ++cells > GRID_MAX_CELLS)
					gridLimit("XLSX exceeds 250,000 worksheet cell records");
				if (tag.local === "pt" && parents.at(-1)?.local === "numCache") {
					const index = parserAttr(tag, "idx");
					if (index !== undefined && (!/^[0-9]+$/.test(index) || Number(index) >= GRID_MAX_ROWS))
						gridLimit("XLSX chart data index exceeds 100,000 rows");
				}

				if (tag.local === "hyperlink" || tag.local === "dimension" || tag.local === "mergeCell") {
					const ref = parserAttr(tag, "ref");
					if (!ref) return;
					const area = rangeArea(checkedRange(ref));
					if (tag.local === "hyperlink") {
						hyperlinkCells += area;
						if (hyperlinkCells > GRID_MAX_CELLS) gridLimit("XLSX hyperlink ranges exceed 250,000 cells in total");
					}
				}
			},
			{
				close: (tag, units) => formulas?.close(tag, units),
				text: (text) => formulas?.text(text),
			},
		);
		if (formulas) {
			const cost = formulas.finish();
			totalArrayChecks += cost.arrayChecks;
			totalSharedUnits += cost.sharedUnits;
			if (totalArrayChecks > 16_000_000 || totalSharedUnits > OFFICE_MAX_READ_BYTES)
				gridLimit("XLSX formula work exceeds the workbook budget");
		}
	}
	if (workbookLinks !== 1) invalid("missing or ambiguous relationship to the XLSX workbook part");
	const usedParts = new Set<string>();
	for (const id of sheets) {
		const rel = relationships.get(id);
		if (!rel || rel.mode === "External") invalid("expected an internal XLSX sheet part");
		const part = rel.target.replace(/^\/?(?:xl\/)?/, "xl/");
		const sheetKind = OFFICE_REL_TYPES.some((base) => rel.type === `${base}/worksheet`)
			? "worksheet"
			: OFFICE_REL_TYPES.some((base) => rel.type === `${base}/chartsheet`)
				? "chartsheet"
				: undefined;
		const tag = partRoots.get(part);
		if (
			!sheetKind ||
			!part.startsWith(`xl/${sheetKind}s/`) ||
			!/^xl\/[^/]+\/[A-Za-z0-9._%-]+\.xml$/.test(part) ||
			!tag ||
			!SPREADSHEET_NS.has(tag.uri) ||
			tag.local !== sheetKind ||
			usedParts.has(part)
		)
			invalid("expected a distinct XLSX worksheet or chart sheet part");
		usedParts.add(part);
		rel.target = `/${part}`;
	}
	// Use the same worksheet targets in the preflight and the downstream parser.
	const rels = [...relationships].map(
		([id, rel]) =>
			`<Relationship Id="${escapeXml(id)}" Type="${escapeXml(rel.type)}" Target="${escapeXml(rel.target)}"${rel.mode ? ` TargetMode="${escapeXml(rel.mode)}"` : ""}/>`,
	);
	output[WORKBOOK_RELS] = strToU8(`<Relationships xmlns="${RELATIONSHIPS}">${rels.join("")}</Relationships>`);
	return output;
}

function odsCount(raw: string | undefined, max: number, label: string, minimum = 1): number {
	if (raw === undefined) return 1;
	// ODF counts are integers; align with the raw decimal consumed by SheetJS.
	const value = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
	if (!Number.isSafeInteger(value) || value < minimum || value > max) gridLimit(`ODS ${label} is out of bounds`);
	return value;
}

const ODS_FORMAT_LENGTHS = new Set([
	"min-integer-digits",
	"min-decimal-places",
	"decimal-places",
	"min-exponent-digits",
	"min-numerator-digits",
	"min-denominator-digits",
	"position",
]);
const ODS_NUMBER_STYLES = new Set([
	"number-style",
	"currency-style",
	"percentage-style",
	"date-style",
	"time-style",
	"text-style",
	"boolean-style",
]);

/** Account for format strings SheetJS builds and attaches to repeated cells. */
function odsStyleBudget() {
	const formats = new Map<string, number>();
	const cellStyles = new Map<string, number>();
	let compiling: { tag: SaxesTagNS; name: string; padding: number; references: number } | undefined;
	let paddingTotal = 0;
	let formatTotal = 0;
	const styleKey = (key: string | undefined) => {
		if (key && key in Object.prototype) invalid("ambiguous ODS style name");
		return key ?? "";
	};
	return {
		open(tag: SaxesTagNS) {
			const local = tag.local.split("_")[0]!;
			if (ODS_NUMBER_STYLES.has(local)) {
				if (!isTag(tag, NUMBER, local) || compiling) gridLimit("ODS number format structure is unsupported");
				if (!tag.isSelfClosing)
					compiling = { tag, name: styleKey(parserAttr(tag, "name", STYLE)), padding: 0, references: 0 };
			}
			for (const attr of Object.values(tag.attributes)) {
				const key = sheetJsAttributeKey(attr);
				if (!ODS_FORMAT_LENGTHS.has(key)) continue;
				// These lengths control SheetJS's fill loops or numeric format
				// slicing. Allow only a bounded, plain decimal form.
				const count = odsCount(attr.value, 1_024, "number format length", 0);
				paddingTotal += count;
				if (paddingTotal > MAX_ODS_EXPANDED_UNITS)
					gridLimit("ODS number format padding exceeds the workbook budget");
				if (compiling) compiling.padding += count;
			}
			if (compiling && local === "map") {
				if (!isTag(tag, STYLE, local)) gridLimit("ODS number format reference is unsupported");
				const from = styleKey(parserAttr(tag, "apply-style-name", STYLE));
				compiling.references += formats.get(from) ?? 0;
				if (compiling.references > MAX_ODS_EXPANDED_UNITS)
					gridLimit("ODS number format references exceed the workbook budget");
			}
			if (local === "style" && parserAttr(tag, "family", STYLE) === "table-cell") {
				if (!isTag(tag, STYLE, local)) gridLimit("ODS cell style structure is unsupported");
				const name = styleKey(parserAttr(tag, "name", STYLE));
				const from = styleKey(parserAttr(tag, "data-style-name", STYLE));
				const units = formats.get(from);
				if (name && units !== undefined) cellStyles.set(name, units);
			}
		},
		close(tag: SaxesTagNS, xmlUnits: number) {
			if (compiling?.tag !== tag) return;
			// Allow for quoting and punctuation added by the format builder.
			const units = 2 * (xmlUnits + compiling.padding) + compiling.references;
			formatTotal += units;
			if (formatTotal > MAX_ODS_EXPANDED_UNITS) gridLimit("ODS number format expansion exceeds the workbook budget");
			if (compiling.name) formats.set(compiling.name, units);
			compiling = undefined;
		},
		cellUnits(tag: SaxesTagNS) {
			return cellStyles.get(styleKey(parserAttr(tag, "style-name", TABLE))) ?? 0;
		},
	};
}

function checkedOds(entries: OfficePackageEntries, budget: XmlBudget): OfficePackageEntries {
	if (Object.keys(entries).some((name) => /^\[content_types\]\.xml$/i.test(name)))
		invalid("unexpected alternate workbook format part");
	const mime = required(entries, "mimetype");
	if (strFromU8(mime) !== ODS_MIME) invalid("expected the OpenDocument spreadsheet MIME type");
	let root = 0;
	let content = 0;
	const manifest = cleanXml(
		"META-INF/manifest.xml",
		required(entries, "META-INF/manifest.xml"),
		budget,
		(tag, parents) => {
			if (parents.length === 0 && !isTag(tag, MANIFEST, "manifest")) invalid("expected the ODS manifest");
			if (["encryption-data", "algorithm", "start-key-generation", "key-derivation"].includes(tag.local))
				invalid("encrypted ODS is not supported");
			if (parents.length === 1 && isTag(tag, MANIFEST, "file-entry")) {
				const path = parserAttr(tag, "full-path", MANIFEST);
				const media = parserAttr(tag, "media-type", MANIFEST);
				if (path === "/") {
					if (media !== ODS_MIME) invalid("expected the ODS spreadsheet manifest type");
					root += 1;
				}
				if (path === "content.xml") {
					if (media !== "text/xml" && media !== "application/xml")
						invalid("expected XML content in the ODS manifest");
					content += 1;
				}
			}
		},
	);
	if (root !== 1 || content !== 1) invalid("missing or ambiguous ODS manifest entries");

	const styles = odsStyleBudget();
	const output: Record<string, Uint8Array> = { mimetype: mime, "META-INF/manifest.xml": manifest };
	// Styles are optional in ODF but SheetJS asks for the part unconditionally.
	const stylesXml = entries["styles.xml"];
	output["styles.xml"] = stylesXml
		? cleanXml(
				"styles.xml",
				stylesXml,
				budget,
				(tag, parents) => {
					if (parents.length === 0 && !isTag(tag, OFFICE, "document-styles")) invalid("expected ODS styles.xml");
					styles.open(tag);
				},
				styles,
			)
		: strToU8(`<office:document-styles xmlns:office="${OFFICE}"/>`);
	const meta = entries["meta.xml"];
	if (meta)
		output["meta.xml"] = cleanXml("meta.xml", meta, budget, (tag, parents) => {
			if (parents.length === 0 && !isTag(tag, OFFICE, "document-meta")) invalid("expected ODS meta.xml");
		});
	let spreadsheets = 0;
	let sheets = 0;
	let rows = 0;
	let rowRepeat = 1;
	let columns = 0;
	let cells = 0;
	let cellTags = 0;
	let matrixRanges = 0;
	let spaces = 0;
	let repeatedUnits = 0;
	let activeCell: { tag: SaxesTagNS; copies: number; spaces: number; styleUnits: number } | undefined;
	output["content.xml"] = cleanXml(
		"content.xml",
		required(entries, "content.xml"),
		budget,
		(tag, parents) => {
			styles.open(tag);
			const parent = parents.at(-1);
			const local = tag.local.split("_")[0]!; // SheetJS normalizes this suffix.
			if (parents.length === 0 && !isTag(tag, OFFICE, "document-content")) invalid("expected ODS content XML");
			if (isTag(tag, OFFICE, "spreadsheet") && parents.length === 2 && isTag(parent, OFFICE, "body"))
				spreadsheets += 1;
			if (local === "s" && tag.prefix === "text") {
				const count = odsCount(parserAttr(tag, "c", TEXT), GRID_MAX_CELLS, "space count");
				spaces += count;
				if (activeCell) activeCell.spaces += count;
				if (spaces > GRID_MAX_CELLS) gridLimit("ODS whitespace expansion exceeds 250,000 characters");
			}
			if (
				local === "a" &&
				!activeCell &&
				Object.values(tag.attributes).some((attr) => sheetJsAttributeKey(attr) === "href")
			)
				gridLimit("ODS cell link metadata outside a cell is unsupported");
			if (["工作表", "行", "数据"].includes(local)) invalid("unexpected non-ODS table markup");
			if (local === "table") {
				if (!isTag(tag, TABLE, local) || !isTag(parent, OFFICE, "spreadsheet") || parents.length !== 3)
					invalid("expected a top-level ODS sheet");
				if (++sheets > WORKBOOK_MAX_SHEETS) gridLimit("workbook exceeds 128 sheets");
				rows = 0;
			}
			if (local === "table-row") {
				if (
					!isTag(tag, TABLE, local) ||
					!parents.some((ancestor) => isTag(ancestor, TABLE, "table")) ||
					parents.some((ancestor) => isTag(ancestor, TABLE, "table-row"))
				)
					invalid("unexpected ODS row");
				rowRepeat = odsCount(parserAttr(tag, "number-rows-repeated", TABLE), LAST_SHEET_ROW + 1, "row repeat");
				// The UOF row-index attribute would override the ODS row counter in SheetJS.
				if (Object.values(tag.attributes).some((attr) => attr.local.split("_")[0] === "行号"))
					invalid("unexpected non-ODS row index");
				rows += rowRepeat;
				if (rows > LAST_SHEET_ROW + 1) gridLimit("ODS row positions exceed the spreadsheet format limit");
				columns = 0;
			}
			if (local === "table-cell" || local === "covered-table-cell") {
				if (!isTag(tag, TABLE, local) || !isTag(parent, TABLE, "table-row")) invalid("unexpected ODS cell");
				const repeat = odsCount(
					parserAttr(tag, "number-columns-repeated", TABLE),
					LAST_SHEET_COLUMN + 1,
					"column repeat",
				);
				columns += repeat;
				if (columns > LAST_SHEET_COLUMN + 1) gridLimit("ODS column positions exceed the spreadsheet format limit");
				// Empty self-closing cells only advance the column; SheetJS can write a
				// single value for a self-closing string, or rowRepeat * repeat values for an open cell.
				if (local === "table-cell") {
					const copies = tag.isSelfClosing ? 1 : rowRepeat * repeat;
					cells += copies;
					activeCell = { tag, copies, spaces: 0, styleUnits: styles.cellUnits(tag) };
				}
				if (cells > GRID_MAX_CELLS) gridLimit("ODS expands beyond 250,000 cell records");
				odsCount(parserAttr(tag, "number-rows-spanned", TABLE), LAST_SHEET_ROW + 1, "row span");
				odsCount(parserAttr(tag, "number-columns-spanned", TABLE), LAST_SHEET_COLUMN + 1, "column span");
				const matrixRows = parserAttr(tag, "number-matrix-rows-spanned", TABLE);
				const matrixCols = parserAttr(tag, "number-matrix-columns-spanned", TABLE);
				if (matrixRows !== undefined || matrixCols !== undefined) {
					odsCount(matrixRows, LAST_SHEET_ROW + 1, "matrix row span");
					odsCount(matrixCols, LAST_SHEET_COLUMN + 1, "matrix column span");
					matrixRanges += 1;
				}
				if (++cellTags * matrixRanges > 4_000_000) gridLimit("ODS matrix formula ranges are too complex");
			}
		},
		{
			close(tag, xmlUnits) {
				styles.close(tag, xmlUnits);
				if (activeCell?.tag !== tag) return;
				// The cell subtree covers text, formulas, links, comments and
				// values in attributes. Add expansion from spaces and named formats.
				repeatedUnits += activeCell.copies * 2 * (xmlUnits + activeCell.spaces + activeCell.styleUnits);
				if (repeatedUnits > MAX_ODS_EXPANDED_UNITS)
					gridLimit("ODS repeated cell text and metadata exceed 32 Mi character units");
				activeCell = undefined;
			},
		},
	);
	if (spreadsheets !== 1 || sheets === 0) invalid("missing the ODS spreadsheet body");
	return output;
}

export function readSheetPackage(input: Uint8Array, format: "xlsx" | "ods") {
	const entries = readPackage(input);
	checkZipNames(entries);
	const budget = { tags: 0, bytes: 0 };
	const parts = format === "xlsx" ? checkedXlsx(entries, budget) : checkedOds(entries, budget);
	return { entries, bytes: packVerifiedEntries(parts) };
}
