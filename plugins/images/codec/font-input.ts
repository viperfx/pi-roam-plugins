import {
	BUNDLED_FAMILIES,
	bundledFile,
	FONT_ERRORS,
	FONT_FAMILIES,
	FONT_WEIGHTS,
	type FontSource,
	fontKind,
	MAX_FONT,
	MAX_FONT_BYTES,
	MAX_FONTS,
	validFontId,
} from "./font-types.ts";

export type WorkspaceFace = {
	id: string;
	family: string;
	aliases: string[];
	postScript: string;
	weight: number;
	italic: boolean;
	file: string;
	bytes: Buffer;
	probe: string;
	hasGlyph: (point: number) => boolean;
};

const familyPattern = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$(?![\s\S])/;
const postScriptPattern = /^[A-Za-z0-9._-]{1,63}$(?![\s\S])/;
const noFont = () => Error(FONT_ERRORS.likely);
const unsupported = new Set([
	"fvar",
	"gvar",
	"avar",
	"HVAR",
	"VVAR",
	"MVAR",
	"cvar",
	"CFF2",
	"COLR",
	"CPAL",
	"CBDT",
	"CBLC",
	"sbix",
	"SVG ",
	"EBDT",
	"EBLC",
	"EBSC",
	"bdat",
	"bloc",
]);
const unicode = new TextDecoder("utf-16be", { fatal: true });

function names(data: Buffer) {
	const count = data.readUInt16BE(2),
		start = data.readUInt16BE(4);
	if (count > 512 || start < 6 + 12 * count || start > data.length || data.readUInt16BE(0) > 1) throw noFont();
	const records = new Map<number, string>();
	const aliases = new Set<string>();
	for (let i = 0; i < count; i++) {
		const offset = 6 + i * 12;
		const platform = data.readUInt16BE(offset),
			encoding = data.readUInt16BE(offset + 2);
		const id = data.readUInt16BE(offset + 6);
		const length = data.readUInt16BE(offset + 8),
			value = start + data.readUInt16BE(offset + 10);
		if (value + length > data.length) throw noFont();
		if (![1, 6, 16].includes(id) || !(platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))))
			continue;
		if (!length || length > 256 || length % 2) throw noFont();
		const name = unicode.decode(data.subarray(value, value + length));
		if (id !== 6) aliases.add(name.toLowerCase());
		// fontdb uses the first supported Unicode name record for each name ID.
		if (!records.has(id)) records.set(id, name);
	}
	const family = records.get(16) ?? records.get(1);
	const postScript = records.get(6);
	if (
		!family ||
		family.trim() !== family ||
		!familyPattern.test(family) ||
		!postScript ||
		!postScriptPattern.test(postScript)
	)
		throw noFont();
	return { family, postScript, aliases: [...aliases] };
}

type GlyphMap = { lookup: (point: number) => boolean; first: () => number | undefined };
function cmap4(data: Buffer, glyphs: number): GlyphMap {
	const doubled = data.readUInt16BE(6),
		count = doubled / 2;
	const endBase = 14,
		startBase = endBase + doubled + 2,
		deltaBase = startBase + doubled,
		rangeBase = deltaBase + doubled;
	if (!Number.isInteger(count) || count < 1 || count > 8192 || rangeBase + doubled > data.length) throw noFont();
	let prior = -1;
	for (let i = 0; i < count; i++) {
		const end = data.readUInt16BE(endBase + 2 * i),
			start = data.readUInt16BE(startBase + 2 * i);
		const slot = rangeBase + 2 * i,
			range = data.readUInt16BE(slot);
		if (
			start > end ||
			start <= prior ||
			(range &&
				(range % 2 || slot + range < rangeBase + doubled || slot + range + 2 * (end - start + 1) > data.length))
		)
			throw noFont();
		prior = end;
	}
	const lookup = (point: number) => {
		if (point > 65535) return false;
		let lo = 0,
			hi = count;
		while (lo < hi) {
			const middle = (lo + hi) >>> 1;
			if (data.readUInt16BE(endBase + 2 * middle) < point) lo = middle + 1;
			else hi = middle;
		}
		if (lo === count) return false;
		const start = data.readUInt16BE(startBase + 2 * lo),
			delta = data.readUInt16BE(deltaBase + 2 * lo);
		if (point < start) return false;
		const slot = rangeBase + 2 * lo,
			range = data.readUInt16BE(slot);
		const raw = range ? data.readUInt16BE(slot + range + 2 * (point - start)) : point;
		const glyph = range && !raw ? 0 : (raw + delta) & 65535;
		return glyph > 0 && glyph < glyphs;
	};
	return {
		lookup,
		first: () => {
			for (let i = 0; i < count; i++) {
				const start = Math.max(33, data.readUInt16BE(startBase + 2 * i));
				const end = Math.min(65533, data.readUInt16BE(endBase + 2 * i), start + 31);
				for (let point = start; point <= end; point++) if (visible(point) && lookup(point)) return point;
			}
		},
	};
}
function cmap12(data: Buffer, glyphs: number): GlyphMap {
	const count = data.readUInt32BE(12);
	if (!count || count > 50_000 || 16 + 12 * count > data.length) throw noFont();
	let prior = -1;
	for (let i = 0; i < count; i++) {
		const at = 16 + i * 12,
			start = data.readUInt32BE(at),
			end = data.readUInt32BE(at + 4),
			glyph = data.readUInt32BE(at + 8);
		if (end > 0x10ffff || start > end || start <= prior || glyph + end - start >= glyphs) throw noFont();
		prior = end;
	}
	const lookup = (point: number) => {
		let lo = 0,
			hi = count;
		while (lo < hi) {
			const middle = (lo + hi) >>> 1,
				at = 16 + middle * 12;
			const start = data.readUInt32BE(at),
				end = data.readUInt32BE(at + 4);
			if (point < start) hi = middle;
			else if (point > end) lo = middle + 1;
			else return data.readUInt32BE(at + 8) + point - start > 0;
		}
		return false;
	};
	return {
		lookup,
		first: () => {
			for (let i = 0; i < count; i++) {
				const at = 16 + i * 12;
				const start = Math.max(33, data.readUInt32BE(at));
				const end = Math.min(data.readUInt32BE(at + 4), start + 31);
				for (let point = start; point <= end; point++) if (visible(point) && lookup(point)) return point;
			}
		},
	};
}
function visible(point: number) {
	return /[\p{L}\p{N}\p{P}\p{S}]/u.test(String.fromCodePoint(point));
}
function readCmap(data: Buffer, glyphs: number) {
	const count = data.readUInt16BE(2);
	if (data.readUInt16BE(0) !== 0 || count > 32 || 4 + 8 * count > data.length) throw noFont();
	const maps = new Map<number, GlyphMap>();
	for (let i = 0; i < count; i++) {
		const at = 4 + 8 * i,
			platform = data.readUInt16BE(at),
			encoding = data.readUInt16BE(at + 2);
		const offset = data.readUInt32BE(at + 4);
		if (!(platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) || maps.has(offset)) continue;
		if (offset + 2 > data.length) throw noFont();
		const format = data.readUInt16BE(offset);
		if (format !== 4 && format !== 12) continue;
		const length = format === 4 ? data.readUInt16BE(offset + 2) : data.readUInt32BE(offset + 4);
		if (offset + length > data.length || length < 16) throw noFont();
		const segment = data.subarray(offset, offset + length);
		maps.set(offset, format === 4 ? cmap4(segment, glyphs) : cmap12(segment, glyphs));
	}
	if (!maps.size) throw noFont();
	const all = [...maps.values()];
	const hasGlyph = (point: number) => all.some(({ lookup }) => lookup(point));
	const probe =
		Array.from("Hag09", (char) => char.codePointAt(0)!).find(hasGlyph) ??
		all.map(({ first }) => first()).find((point) => point !== undefined);
	if (probe === undefined) throw noFont();
	return { hasGlyph, probe: String.fromCodePoint(probe) };
}

function parse(bytes: Buffer, descriptor: FontSource, slot: number): WorkspaceFace {
	if (fontKind(bytes) !== descriptor.kind) throw noFont();
	const count = bytes.readUInt16BE(4);
	const end = 12 + count * 16;
	if (count < 1 || count > 80 || end > bytes.length) throw noFont();
	const tables = new Map<string, Buffer>();
	const spans: [number, number][] = [];
	for (let i = 0; i < count; i++) {
		const at = 12 + 16 * i,
			tag = bytes.toString("latin1", at, at + 4);
		const offset = bytes.readUInt32BE(at + 8),
			length = bytes.readUInt32BE(at + 12);
		if (
			!/^[\x20-\x7e]{4}$/.test(tag) ||
			unsupported.has(tag) ||
			tables.has(tag) ||
			offset < end ||
			offset % 4 ||
			offset + length > bytes.length
		)
			throw noFont();
		if (length) spans.push([offset, offset + length]);
		tables.set(tag, bytes.subarray(offset, offset + length));
	}
	spans.sort((a, b) => a[0] - b[0]);
	if (spans.some(([offset], i) => i > 0 && offset < spans[i - 1]![1])) throw noFont();
	const table = (name: string, minimum: number) => {
		const data = tables.get(name);
		if (!data || data.length < minimum) throw noFont();
		return data;
	};
	const head = table("head", 54),
		maxp = table("maxp", 6),
		hhea = table("hhea", 36),
		os2 = table("OS/2", 64);
	const units = head.readUInt16BE(18),
		glyphs = maxp.readUInt16BE(4),
		metrics = hhea.readUInt16BE(34);
	if (
		head.readUInt32BE(12) !== 0x5f0f3cf5 ||
		units < 16 ||
		units > 16_384 ||
		!glyphs ||
		!metrics ||
		metrics > glyphs ||
		hhea.readUInt16BE(10) > 4 * units ||
		[4, 6, 8].some((at) => Math.abs(hhea.readInt16BE(at)) > 4 * units) ||
		[36, 38, 40, 42].some((at) => Math.abs(head.readInt16BE(at)) > 4 * units) ||
		head.readInt16BE(36) > head.readInt16BE(40) ||
		head.readInt16BE(38) > head.readInt16BE(42)
	)
		throw noFont();
	table("hmtx", 4 * metrics + 2 * (glyphs - metrics));
	if (descriptor.kind === "ttf") {
		if (tables.has("CFF ")) throw noFont();
		const format = head.readInt16BE(50);
		if (format !== 0 && format !== 1) throw noFont();
		const step = format === 1 ? 4 : 2;
		const loca = table("loca", (glyphs + 1) * step),
			glyf = table("glyf", 1);
		let prior = 0;
		for (let i = 0; i <= glyphs; i++) {
			const end = step === 4 ? loca.readUInt32BE(4 * i) : 2 * loca.readUInt16BE(2 * i);
			if (end < prior || end > glyf.length) throw noFont();
			prior = end;
		}
	} else {
		if (tables.has("glyf") || tables.has("loca")) throw noFont();
		if (table("CFF ", 4)[0] !== 1) throw noFont();
	}
	const weight = os2.readUInt16BE(4);
	if (weight < 1 || weight > 1000) throw noFont();
	return {
		id: descriptor.id,
		bytes,
		file: `User${slot}.${descriptor.kind}`,
		weight,
		italic: (os2.readUInt16BE(62) & 513) !== 0,
		...names(table("name", 6)),
		...readCmap(table("cmap", 4), glyphs),
	};
}

export function unpackFonts(value: unknown, bytes: Buffer) {
	if (value === undefined) return { fonts: [] as WorkspaceFace[], imageBytes: bytes };
	if (!Array.isArray(value) || value.length > MAX_FONTS) throw Error(FONT_ERRORS.files);
	const ids = new Set<string>();
	const names = new Set([
		...Object.values(BUNDLED_FAMILIES).map(({ name }) => name.toLowerCase()),
		"serif",
		"sans-serif",
		"monospace",
		"cursive",
		"fantasy",
		"system-ui",
	]);
	const postScripts = new Set(
		FONT_FAMILIES.flatMap((name) =>
			FONT_WEIGHTS.map((weight) => bundledFile(name, weight).slice(0, -4).toLowerCase()),
		),
	);
	let total = 0;
	for (const item of value) {
		if (
			!item ||
			typeof item !== "object" ||
			Object.keys(item).length !== 3 ||
			!validFontId(item.id) ||
			ids.has(item.id) ||
			(item.kind !== "ttf" && item.kind !== "otf")
		)
			throw Error(FONT_ERRORS.files);
		ids.add(item.id);
		if (!Number.isInteger(item.length) || item.length < 12 || item.length > MAX_FONT) throw Error(FONT_ERRORS.budget);
		total += item.length;
		if (total > MAX_FONT_BYTES || total > bytes.length) throw Error(FONT_ERRORS.budget);
	}
	const imageBytes = bytes.subarray(0, bytes.length - total);
	let at = imageBytes.length;
	const fonts = (value as FontSource[]).map((entry, slot) => {
		let face: WorkspaceFace;
		try {
			face = parse(bytes.subarray(at, at + entry.length), entry, slot);
		} catch {
			throw noFont();
		}
		at += entry.length;
		if (face.aliases.some((name) => names.has(name)) || postScripts.has(face.postScript.toLowerCase()))
			throw Error(FONT_ERRORS.duplicate);
		for (const name of face.aliases) names.add(name);
		postScripts.add(face.postScript.toLowerCase());
		return face;
	});
	return { fonts, imageBytes };
}

export function requireGlyphs(face: WorkspaceFace, text: string) {
	for (const char of text) {
		if (char !== "\n" && char !== "\r" && char !== "\t" && !face.hasGlyph(char.codePointAt(0)!))
			throw Error(FONT_ERRORS.glyph);
	}
}
