import { Inflate, zipSync } from "fflate";
import { OFFICE_MAX_READ_BYTES } from "./contract.ts";

const MAX_ARCHIVE_ENTRIES = 4096;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 128 * 1024 * 1024;

/**
 * Read a fetch response with a hard byte cap, streaming so an oversized (or
 * lying-Content-Length) body is refused and cancelled instead of buffered
 * whole before the archive checks below ever run.
 */
export async function readBoundedResponseBytes(
	response: Response,
	maxBytes: number = OFFICE_MAX_READ_BYTES,
): Promise<Uint8Array> {
	const limit = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MiB` : `${maxBytes} byte`;
	const tooLarge = () => new Error(`Office document exceeds the ${limit} limit.`);
	// Content-Length counts wire bytes; only trust it as an early refusal when
	// the body is not content-encoded (fetch exposes decoded bytes).
	const encoding = response.headers.get("content-encoding");
	if (!encoding || encoding === "identity") {
		const declared = Number(response.headers.get("content-length"));
		if (Number.isFinite(declared) && declared > maxBytes) {
			await response.body?.cancel().catch(() => {});
			throw tooLarge();
		}
	}
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw tooLarge();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

// ── Verified ZIP package reading ─────────────────────────────────────────────
//
// Use only the contents verified here, or make a fresh ZIP for parsers that
// need one. Verify local and central entries, declared sizes, actual expanded
// sizes and CRCs. Never pass the original archive to a downstream parser.

interface ArchiveEntry {
	readonly name: string;
	readonly method: number;
	readonly crc: number;
	readonly compressedSize: number;
	readonly originalSize: number;
	readonly dataStart: number;
}

function invalidArchive(detail: string): Error {
	return new Error(`Invalid Office archive: ${detail}`);
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32Update(crc: number, bytes: Uint8Array): number {
	let c = crc;
	for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
	return c;
}

/** ZIP64 extra-field values, in field order, for the fields that are saturated. */
function zip64Values(
	view: DataView,
	extraStart: number,
	extraLength: number,
	saturated: readonly boolean[],
): { values: (number | undefined)[]; present: boolean } {
	const values: (number | undefined)[] = saturated.map(() => undefined);
	let present = false;
	let at = extraStart;
	const end = extraStart + extraLength;
	while (at + 4 <= end) {
		const tag = view.getUint16(at, true);
		const length = view.getUint16(at + 2, true);
		if (at + 4 + length > end) throw invalidArchive("truncated extra field.");
		if (tag === 0x0001) {
			present = true;
			let cursor = at + 4;
			for (let i = 0; i < saturated.length; i += 1) {
				if (!saturated[i]) continue;
				if (cursor + 8 > at + 4 + length) throw invalidArchive("truncated ZIP64 extra field.");
				const value = view.getBigUint64(cursor, true);
				if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidArchive("ZIP64 size is too large.");
				values[i] = Number(value);
				cursor += 8;
			}
		}
		at += 4 + length;
	}
	return { values, present };
}

function parsePackage(bytes: Uint8Array): ArchiveEntry[] {
	if (bytes.byteLength > OFFICE_MAX_READ_BYTES) throw new Error("Office document exceeds the 32 MiB limit.");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const u16 = (at: number) => view.getUint16(at, true);
	const u32 = (at: number) => view.getUint32(at, true);
	if (bytes.byteLength < 22) throw invalidArchive("file is too small to be a ZIP archive.");

	// End of central directory: the last record, allowing for a trailing comment.
	let eocd = -1;
	const scanFrom = Math.max(0, bytes.byteLength - 22 - 0xffff);
	for (let at = bytes.byteLength - 22; at >= scanFrom; at -= 1) {
		if (u32(at) === 0x06054b50 && at + 22 + u16(at + 20) === bytes.byteLength) {
			eocd = at;
			break;
		}
	}
	if (eocd < 0) throw invalidArchive("missing end of central directory.");
	if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) throw invalidArchive("multi-disk archives are not supported.");

	let entryCount = u16(eocd + 10);
	let centralSize = u32(eocd + 12);
	let centralOffset = u32(eocd + 16);
	let centralEndLimit = eocd;
	if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
		// ZIP64: locator immediately before the EOCD, record before that.
		const locator = eocd - 20;
		if (locator < 0 || u32(locator) !== 0x07064b50) throw invalidArchive("missing ZIP64 locator.");
		const recordAt = view.getBigUint64(locator + 8, true);
		if (recordAt > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidArchive("ZIP64 offset is too large.");
		const record = Number(recordAt);
		if (record + 56 > locator || u32(record) !== 0x06064b50) throw invalidArchive("missing ZIP64 record.");
		const count = view.getBigUint64(record + 32, true);
		const size = view.getBigUint64(record + 40, true);
		const offset = view.getBigUint64(record + 48, true);
		if (
			count > BigInt(Number.MAX_SAFE_INTEGER) ||
			size > BigInt(Number.MAX_SAFE_INTEGER) ||
			offset > BigInt(Number.MAX_SAFE_INTEGER)
		)
			throw invalidArchive("ZIP64 directory is too large.");
		entryCount = Number(count);
		centralSize = Number(size);
		centralOffset = Number(offset);
		centralEndLimit = record;
	}
	if (entryCount > MAX_ARCHIVE_ENTRIES) throw new Error(`Office archive exceeds ${MAX_ARCHIVE_ENTRIES} entries.`);
	if (centralOffset + centralSize > centralEndLimit) throw invalidArchive("central directory overruns the file.");

	interface CentralEntry extends Omit<ArchiveEntry, "dataStart"> {
		readonly nameBytes: Uint8Array;
		readonly localOffset: number;
	}
	const central: CentralEntry[] = [];
	const seenNames = new Set<string>();
	const nameDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let expandedTotal = 0;
	let at = centralOffset;
	for (let i = 0; i < entryCount; i += 1) {
		if (at + 46 > centralOffset + centralSize || u32(at) !== 0x02014b50)
			throw invalidArchive("malformed central directory.");
		const flags = u16(at + 8);
		if (flags & 0x0001) throw invalidArchive("encrypted entries are not supported.");
		const method = u16(at + 10);
		const crc = u32(at + 16);
		let compressedSize = u32(at + 20);
		let originalSize = u32(at + 24);
		const nameLength = u16(at + 28);
		const extraLength = u16(at + 30);
		const commentLength = u16(at + 32);
		if (u16(at + 34) !== 0) throw invalidArchive("multi-disk archives are not supported.");
		let localOffset = u32(at + 42);
		const nameStart = at + 46;
		if (nameStart + nameLength + extraLength + commentLength > centralOffset + centralSize)
			throw invalidArchive("malformed central directory entry.");
		const {
			values: [zip64Original, zip64Compressed, zip64Offset],
		} = zip64Values(view, nameStart + nameLength, extraLength, [
			originalSize === 0xffffffff,
			compressedSize === 0xffffffff,
			localOffset === 0xffffffff,
		]);
		originalSize = zip64Original ?? originalSize;
		compressedSize = zip64Compressed ?? compressedSize;
		localOffset = zip64Offset ?? localOffset;
		const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
		let name: string;
		try {
			name = nameDecoder.decode(nameBytes);
		} catch {
			throw invalidArchive("entry names must be UTF-8.");
		}
		const parts = name.replace(/\/$/, "").split("/");
		if (/[\p{Cc}\\]/u.test(name) || parts.some((part) => !part || part === "." || part === ".."))
			throw invalidArchive("entry names must be relative package paths.");
		const key = parts.join("/").toUpperCase().toLowerCase();
		if (seenNames.has(key)) throw invalidArchive("entry names are ambiguous after normalization.");
		seenNames.add(key);
		if (method === 0 && compressedSize !== originalSize) throw invalidArchive("stored entry size mismatch.");
		if (originalSize > MAX_ENTRY_BYTES || expandedTotal + originalSize > MAX_EXPANDED_BYTES)
			throw new Error("Office archive exceeds the expanded size limit (32 MiB per file, 128 MiB total).");
		expandedTotal += originalSize;
		central.push({ name, nameBytes, method, crc, compressedSize, originalSize, localOffset });
		at = nameStart + nameLength + extraLength + commentLength;
	}
	if (at !== centralOffset + centralSize) throw invalidArchive("central directory size mismatch.");

	// Walk the local headers as one exact chain and reconcile each with the
	// central directory, so a local-header-scanning parser sees the same
	// entries at the same declared sizes.
	const byOffset = new Map(central.map((entry) => [entry.localOffset, entry]));
	const entries: ArchiveEntry[] = [];
	let cursor = 0;
	while (cursor < centralOffset) {
		if (cursor + 30 > centralOffset || u32(cursor) !== 0x04034b50)
			throw invalidArchive("local entries do not form a single chain before the central directory.");
		const entry = byOffset.get(cursor);
		if (!entry) throw invalidArchive("local entry is missing from the central directory.");
		const flags = u16(cursor + 6);
		if (flags & 0x0001) throw invalidArchive("encrypted entries are not supported.");
		const method = u16(cursor + 8);
		let crc = u32(cursor + 14);
		let compressedSize = u32(cursor + 18);
		let originalSize = u32(cursor + 22);
		const nameLength = u16(cursor + 26);
		const extraLength = u16(cursor + 28);
		const nameStart = cursor + 30;
		const dataStart = nameStart + nameLength + extraLength;
		if (dataStart > centralOffset) throw invalidArchive("truncated local header.");
		const {
			values: [zip64Original, zip64Compressed],
			present: zip64Local,
		} = zip64Values(view, nameStart + nameLength, extraLength, [
			originalSize === 0xffffffff,
			compressedSize === 0xffffffff,
		]);
		originalSize = zip64Original ?? originalSize;
		compressedSize = zip64Compressed ?? compressedSize;
		const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
		if (
			method !== entry.method ||
			nameBytes.length !== entry.nameBytes.length ||
			nameBytes.some((byte, i) => byte !== entry.nameBytes[i])
		)
			throw invalidArchive(`local header for "${entry.name}" disagrees with the central directory.`);
		const descriptor = (flags & 0x0008) !== 0;
		if (descriptor) {
			// Local CRC/sizes may be zeroed; when present they must still agree.
			if (
				(crc !== 0 && crc !== entry.crc) ||
				(compressedSize !== 0 && compressedSize !== entry.compressedSize) ||
				(originalSize !== 0 && originalSize !== entry.originalSize)
			)
				throw invalidArchive(`local header for "${entry.name}" disagrees with the central directory.`);
		} else if (crc !== entry.crc || compressedSize !== entry.compressedSize || originalSize !== entry.originalSize) {
			throw invalidArchive(`local header for "${entry.name}" disagrees with the central directory.`);
		}
		const dataEnd = dataStart + entry.compressedSize;
		if (dataEnd > centralOffset) throw invalidArchive(`entry "${entry.name}" overruns the central directory.`);
		cursor = dataEnd;
		if (descriptor) {
			// Data descriptor: optional signature, then CRC and both sizes
			// (8-byte sizes when the entry is ZIP64-sized).
			const wide = zip64Local || entry.compressedSize >= 0xffffffff || entry.originalSize >= 0xffffffff;
			const sizeBytes = wide ? 8 : 4;
			if (cursor + 4 <= centralOffset && u32(cursor) === 0x08074b50) cursor += 4;
			if (cursor + 4 + sizeBytes * 2 > centralOffset) throw invalidArchive("truncated data descriptor.");
			crc = u32(cursor);
			const readSize = (offset: number) => (wide ? Number(view.getBigUint64(offset, true)) : u32(offset));
			if (
				crc !== entry.crc ||
				readSize(cursor + 4) !== entry.compressedSize ||
				readSize(cursor + 4 + sizeBytes) !== entry.originalSize
			)
				throw invalidArchive(`data descriptor for "${entry.name}" disagrees with the central directory.`);
			cursor += 4 + sizeBytes * 2;
		}
		entries.push({
			name: entry.name,
			method: entry.method,
			crc: entry.crc,
			compressedSize: entry.compressedSize,
			originalSize: entry.originalSize,
			dataStart,
		});
	}
	if (cursor !== centralOffset || entries.length !== central.length)
		throw invalidArchive("local entries do not match the central directory.");
	return entries;
}

/**
 * Inflate one entry, counting actual output and refusing as soon as it passes
 * the declared size. Compressed input is fed in small slices so a single
 * output chunk stays bounded even for a highly compressible stream.
 */
function expandEntry(bytes: Uint8Array, entry: ArchiveEntry): Uint8Array {
	const data = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
	if (entry.method === 0) {
		if (data.byteLength !== entry.originalSize) throw invalidArchive(`entry "${entry.name}" size mismatch.`);
		if ((crc32Update(0xffffffff, data) ^ 0xffffffff) >>> 0 !== entry.crc)
			throw invalidArchive(`entry "${entry.name}" failed its CRC check.`);
		return new Uint8Array(data);
	}
	if (entry.method !== 8) throw invalidArchive(`entry "${entry.name}" uses unsupported compression ${entry.method}.`);
	const out = new Uint8Array(entry.originalSize);
	let produced = 0;
	let crc = 0xffffffff;
	const inflate = new Inflate((chunk) => {
		if (produced + chunk.byteLength > entry.originalSize)
			throw new Error(
				`Office archive entry "${entry.name}" expands beyond its declared size (${entry.originalSize} bytes).`,
			);
		crc = crc32Update(crc, chunk);
		out.set(chunk, produced);
		produced += chunk.byteLength;
	});
	const SLICE = 8192;
	try {
		for (let at = 0; at < data.byteLength; at += SLICE)
			inflate.push(data.subarray(at, Math.min(at + SLICE, data.byteLength)), at + SLICE >= data.byteLength);
		if (data.byteLength === 0) inflate.push(data, true);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Office archive entry")) throw error;
		throw invalidArchive(`entry "${entry.name}" cannot be inflated.`);
	}
	if (produced !== entry.originalSize)
		throw invalidArchive(
			`entry "${entry.name}" expands to ${produced} bytes, not its declared ${entry.originalSize}.`,
		);
	if ((crc ^ 0xffffffff) >>> 0 !== entry.crc) throw invalidArchive(`entry "${entry.name}" failed its CRC check.`);
	return out;
}

export type OfficePackageEntries = Readonly<Record<string, Uint8Array>>;

export function readPackage(bytes: Uint8Array): OfficePackageEntries {
	const entries = parsePackage(bytes);
	const out: Record<string, Uint8Array> = Object.create(null);
	for (const entry of entries) out[entry.name] = expandEntry(bytes, entry);
	return out;
}

/** A stored ZIP with fresh headers and only the validated contents. */
export function packVerifiedEntries(entries: OfficePackageEntries): Uint8Array {
	let total = 0;
	for (const data of Object.values(entries)) {
		total += data.byteLength;
		if (data.byteLength > MAX_ENTRY_BYTES || total > MAX_EXPANDED_BYTES)
			throw new Error("Office archive exceeds the expanded size limit (32 MiB per file, 128 MiB total).");
	}
	return zipSync(entries, { level: 0 });
}

export function readCanonicalPackage(bytes: Uint8Array): {
	readonly entries: OfficePackageEntries;
	readonly bytes: Uint8Array;
} {
	const entries = readPackage(bytes);
	return { entries, bytes: packVerifiedEntries(entries) };
}
