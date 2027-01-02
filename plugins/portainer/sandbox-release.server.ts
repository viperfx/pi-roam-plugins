import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { type OutboundHttpRequest, sendNodeHttp } from "../../shared/outbound-http/transport.server.ts";
import { refused } from "./machine-policy.ts";
import { PI_ENV_NOTICES } from "./sandbox-daemon-notices.ts";
import { type DockerArch, digestOf } from "./sandbox-registry.server.ts";
import { PI_ENV_ARCHIVE, PI_ENV_INTEGRITY } from "./sandbox-release.ts";

export const MAX_DAEMON = 16 * 1024 * 1024;
const MAX_ARCHIVE = 48 * 1024 * 1024;
const MAX_EXPANDED = 80 * 1024 * 1024;
const decode = promisify(gunzip);

// x64 upstream is static PIE: relocation metadata is allowed, but not a loader,
// shared-library declarations or other dynamic loading directives.
const PIE_TAGS = new Set([
	3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 21, 25, 26, 27, 28, 30, 0x6ffffef5, 0x6ffffff9, 0x6ffffffb,
]);
function isStaticPie(bytes: Buffer, offset: bigint, size: bigint) {
	if (size < 16n || size % 16n !== 0n || size > 4096n || offset + size > bytes.length) return false;
	let pie = false;
	for (let at = Number(offset); at < Number(offset + size); at += 16) {
		const tag = Number(bytes.readBigUInt64LE(at));
		if (tag === 0) return pie;
		if (!PIE_TAGS.has(tag)) return false;
		if (tag === 0x6ffffffb && bytes.readBigUInt64LE(at + 8) & 0x08000000n) pie = true;
	}
	return false;
}

export function validateDaemon(bytes: Buffer, arch: DockerArch) {
	const unsafe = () =>
		refused("the release pi-env is not a bounded static executable for the selected Linux architecture");
	if (
		bytes.length < 120 ||
		bytes.length > MAX_DAEMON ||
		bytes.readUInt32BE(0) !== 0x7f454c46 ||
		bytes[4] !== 2 ||
		bytes[5] !== 1 ||
		bytes[6] !== 1 ||
		(bytes[7] !== 0 && bytes[7] !== 3) ||
		(bytes.readUInt16LE(16) !== 2 && bytes.readUInt16LE(16) !== 3) ||
		bytes.readUInt16LE(18) !== (arch === "amd64" ? 62 : 183) ||
		bytes.readUInt32LE(20) !== 1 ||
		bytes.readUInt16LE(52) !== 64 ||
		bytes.readUInt16LE(54) !== 56
	)
		throw unsafe();
	const offset = Number(bytes.readBigUInt64LE(32));
	const count = bytes.readUInt16LE(56);
	const entry = bytes.readBigUInt64LE(24);
	if (count < 1 || count > 64 || offset < 64 || offset + count * 56 > bytes.length) throw unsafe();
	let executable = false;
	let pie = false;
	const needsPie = bytes.readUInt16LE(16) === 3;
	for (let at = offset; at < offset + count * 56; at += 56) {
		const type = bytes.readUInt32LE(at);
		if (type === 3) throw unsafe(); // PT_INTERP
		const file = bytes.readBigUInt64LE(at + 8);
		const addr = bytes.readBigUInt64LE(at + 16);
		const size = bytes.readBigUInt64LE(at + 32);
		if (type === 2) {
			// PT_DYNAMIC
			if (!needsPie || pie || !isStaticPie(bytes, file, size)) throw unsafe();
			pie = true;
		}
		if (type !== 1) continue;
		if (file + size > bytes.length || size > bytes.readBigUInt64LE(at + 40)) throw unsafe();
		if (bytes.readUInt32LE(at + 4) & 1 && entry >= addr && entry < addr + size) executable = true;
	}
	if (!executable || needsPie !== pie) throw unsafe();
	return digestOf(bytes);
}

// Reviewed npm release bytes; keep in sync with tools/hydra/release.mjs's daemonPin.
const hashes: Readonly<Record<DockerArch, string>> = {
	amd64: "sha256:0a39d50ad7ce1e39bbece011bc144bd0f326f8aa1f53731351ea10fc7a4c9e58",
	arm64: "sha256:32c1ddc5e32748e834922575fbf2abb777dcc2ae01a2e4c5f687df53c4a48214",
};
const RELEASE = { integrity: PI_ENV_INTEGRITY, hashes };

function selectEntries(tar: Buffer, wanted: string[]) {
	const bad = () => refused("the pinned npm archive did not contain the expected regular release files");
	const selected = new Map<string, Buffer>();
	let count = 0;
	for (let offset = 0; offset + 512 <= tar.length; ) {
		const head = tar.subarray(offset, offset + 512);
		if (head.every((byte) => byte === 0)) {
			if (
				tar.length - offset < 1024 ||
				!tar.subarray(offset).every((byte) => byte === 0) ||
				selected.size !== wanted.length
			)
				throw bad();
			return selected;
		}
		if (++count > 2048) throw bad();
		const octal = (from: number, to: number) => {
			const value = head.toString("ascii", from, to).split("\0", 1)[0]!.trim();
			if (!/^[0-7]+$/.test(value)) throw bad();
			return Number.parseInt(value, 8);
		};
		const checksum = head.reduce((sum, byte, at) => sum + (at >= 148 && at < 156 ? 32 : byte), 0);
		if (checksum !== octal(148, 156)) throw bad();
		const size = octal(124, 136);
		const end = offset + 512 + size;
		if (!Number.isSafeInteger(end) || end > tar.length) throw bad();
		const word = (from: number, to: number) => head.toString("utf8", from, to).split("\0", 1)[0]!;
		const prefix = word(345, 500);
		const path = `${prefix ? `${prefix}/` : ""}${word(0, 100)}`;
		if (wanted.includes(path)) {
			if ((head[156] !== 0 && head[156] !== 48) || word(157, 257) || selected.has(path) || size > MAX_DAEMON)
				throw bad();
			selected.set(path, tar.subarray(offset + 512, end));
		}
		offset = offset + 512 + Math.ceil(size / 512) * 512;
	}
	throw bad();
}

/** No archive path is extracted on disk or sent to Docker. Only the pinned Linux daemon is returned. */
export async function daemonFromArchive(archive: Buffer, arch: DockerArch, signal: AbortSignal, release = RELEASE) {
	signal.throwIfAborted();
	if (
		archive.length > MAX_ARCHIVE ||
		`sha512-${createHash("sha512").update(archive).digest("base64")}` !== release.integrity
	)
		throw refused("the npm pi-env archive did not match the approved release integrity");
	let tar: Buffer;
	try {
		tar = await decode(archive, { maxOutputLength: MAX_EXPANDED });
	} catch {
		throw refused("the pinned npm archive could not be decoded within the setup limit");
	}
	signal.throwIfAborted();
	const executable = `package/bin/pi-env-linux-${arch === "amd64" ? "x64" : "arm64"}/pi-env`;
	const notices = "package/THIRD_PARTY_NOTICES.md";
	const entries = selectEntries(tar, [executable, notices]);
	if (!entries.get(notices)!.equals(Buffer.from(PI_ENV_NOTICES)))
		throw refused("the npm pi-env notices did not match the reviewed release");
	const bytes = entries.get(executable)!;
	if (validateDaemon(bytes, arch) !== release.hashes[arch])
		throw refused("the npm pi-env executable did not match the approved Linux architecture hash");
	return Buffer.from(bytes);
}

async function getArchive(req: OutboundHttpRequest, maxBytes: number) {
	const failed = () =>
		refused(
			"Pi Roam could not download the pinned pi-env package from npm. Check the Pi server’s connection to npm before retrying",
		);
	try {
		const { status, bytes } = await sendNodeHttp(req, {
			accepts: (status) => status === 200,
			maxBytes,
			tooLarge: failed,
			timedOut: failed,
		});
		if (status !== 200) throw failed();
		return bytes;
	} catch {
		throw failed();
	}
}

export async function downloadStockDaemon(arch: DockerArch, signal: AbortSignal, get = getArchive) {
	const archive = await get(
		{
			method: "GET",
			url: PI_ENV_ARCHIVE,
			headers: { Accept: "application/octet-stream" },
			allowInsecureTls: false,
			signal,
			timeoutMs: 35_000,
		},
		MAX_ARCHIVE,
	);
	return daemonFromArchive(archive, arch, signal);
}
