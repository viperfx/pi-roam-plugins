import dns from "node:dns";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isAbsolute } from "node:path";
import { invalid } from "@earendil-works/pi-roam/v1";

const LIMIT = 64 * 1024;

/**
 * Public-address policy for feed endpoints, mirroring rcarmo.notify's webhook policy
 * (plugins may not import a sibling plugin's private modules, so it is restated here).
 * Only globally routable addresses are eligible: private, loopback, link-local
 * (including cloud metadata), CGNAT, documentation, benchmarking, multicast and
 * reserved ranges are refused, as are IPv4-mapped/NAT64/6to4 IPv6 forms.
 */
export function isPublicFeedAddress(address: string): boolean {
	if (address.includes(":")) {
		if (!/^[\da-f:.]+$/i.test(address)) return false;
		let host: string;
		try {
			host = new URL(`https://[${address}]/`).hostname.slice(1, -1);
		} catch {
			return false;
		}
		const [first, second] = host.split(":").map((part) => Number.parseInt(part, 16));
		return (
			first! >= 0x2000 &&
			first! <= 0x3fff &&
			!(first === 0x2001 && (second! < 0x200 || second === 0xdb8 || Number.isNaN(second))) &&
			first !== 0x2002 && // 6to4
			first !== 0x3ffe && // retired 6bone
			first !== 0x3fff // documentation (conservatively exclude the entire /16)
		);
	}
	if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return false;
	const parts = address.split(".").map(Number);
	if (parts.some((part) => part > 255) || parts.join(".") !== address) return false;
	const [a, b, c] = parts as [number, number, number, number];
	return !(
		a === 0 ||
		a === 10 ||
		a === 127 ||
		a >= 224 ||
		(a === 100 && b >= 64 && b < 128) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b < 32) ||
		(a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99) || b === 168)) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113)
	);
}

const PRIVATE_SUFFIXES = ["localhost", "local", "internal", "lan", "home.arpa", "ts.net", "onion"] as const;

export function endpoint(raw: string) {
	const url = URL.parse(raw);
	if (!url || url.protocol !== "https:" || url.username || url.password || url.hash || /[\s\\]/.test(raw))
		throw invalid("args", "Use an HTTPS URL without embedded credentials or fragments.");
	// The URL parser canonicalizes exotic IPv4 forms (0x7f000001, 2130706433) to dotted
	// quads, so a literal check here sees the address that would actually be dialed.
	const host = url.hostname.replace(/\.$/, "");
	const literal = host.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(host);
	const publicHost = literal
		? isPublicFeedAddress(host.replace(/^\[|\]$/g, ""))
		: host.length <= 253 &&
			host.includes(".") &&
			host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
			!PRIVATE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
	if (!publicHost)
		throw invalid("args", "Use a public HTTPS endpoint; private, local and single-label hosts are refused.");
	return url.href;
}

type DnsLookupAll = (
	hostname: string,
	options: { all: true },
	callback: (error: NodeJS.ErrnoException | null, records: dns.LookupAddress[]) => void,
) => void;

/**
 * Checked DNS lookup handed to https.request: the addresses validated here are the
 * ones the socket dials (no resolve-then-fetch rebinding window), while the URL still
 * supplies the Host header and TLS peer name. Every answer must be public, so a name
 * that mixes public and private records fails closed.
 */
export function publicFeedLookup(resolve: DnsLookupAll = dns.lookup as DnsLookupAll): LookupFunction {
	return (hostname, options, callback) => {
		// Absolute name: system search domains must not expand it to an internal host.
		resolve(`${hostname.replace(/\.$/, "")}.`, { all: true }, (error, records) => {
			if (error) return callback(error, "");
			if (
				records.length === 0 ||
				records.some(({ address, family }) => isIP(address) !== family || !isPublicFeedAddress(address))
			) {
				return callback(new Error("Feed endpoint DNS did not return exclusively public addresses."), "");
			}
			if (options.all) return callback(null, records);
			const chosen = records.find(({ family }) => !options.family || family === options.family);
			if (!chosen) return callback(new Error("Feed endpoint DNS did not return the required address family."), "");
			callback(null, chosen.address, chosen.family);
		});
	};
}

export interface FeedResponse {
	readonly status: number;
	readonly contentLength: number | null;
	readonly chunks: AsyncIterable<Uint8Array>;
	cancel(): void;
}
export type FeedTransport = (
	url: URL,
	headers: Readonly<Record<string, string>>,
	signal: AbortSignal,
) => Promise<FeedResponse>;

/** Direct HTTPS GET with pinned, checked DNS. https.request never follows redirects. */
const httpsFeedTransport: FeedTransport = (url, headers, signal) =>
	new Promise((resolve, reject) => {
		const request = https.request(
			url,
			{
				agent: false,
				lookup: publicFeedLookup(),
				method: "GET",
				headers,
				rejectUnauthorized: true,
				signal,
			},
			(response) => {
				const length = Number(response.headers["content-length"]);
				resolve({
					status: response.statusCode ?? 0,
					contentLength: Number.isFinite(length) && response.headers["content-length"] ? length : null,
					chunks: response,
					cancel: () => response.destroy(),
				});
			},
		);
		request.once("error", reject);
		request.end();
	});

/** A fixed owner-selected GET, never a request constructed by a script. No redirects, retries or cookies. */
export async function readEndpoint(
	url: string,
	token: string,
	signal: AbortSignal,
	transport: FeedTransport = httpsFeedTransport,
) {
	const response = await transport(
		new URL(endpoint(url)),
		{
			Accept: "application/json",
			// No transparent decompression on this transport; ask for identity so the
			// 64 KiB cap applies to the bytes actually parsed.
			"Accept-Encoding": "identity",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		signal,
	);
	try {
		if (response.status < 200 || response.status >= 300 || (response.contentLength ?? 0) > LIMIT)
			throw new Error("Request refused");
		const bytes = new Uint8Array(LIMIT);
		let length = 0;
		for await (const value of response.chunks) {
			if (length + value.length > LIMIT) throw new Error("Response too large");
			bytes.set(value, length);
			length += value.length;
		}
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
		if (token && text.includes(token)) throw new Error("Reflected credential");
		const data: unknown = JSON.parse(text);
		if (token && JSON.stringify(data).includes(token)) throw new Error("Reflected credential");
		return data;
	} finally {
		response.cancel();
	}
}

export function fileParts(path: string) {
	const parts = path.split("/");
	if (parts.length > 16 || parts.some((p) => !p || p.startsWith(".") || /[\\:\p{Cc}]/u.test(p)))
		throw invalid("args", "Use a relative workspace file without hidden entries or traversal.");
	return parts;
}

// Linux openat-style traversal: hold the directory descriptor while opening each next component.
// A realpath check followed by readFile would let a concurrent rename substitute a symlink.
const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export async function pinFolder(folder: string) {
	if (process.platform !== "linux" || !isAbsolute(folder) || folder === "/")
		throw new Error("A local Linux workspace folder is required");
	const root = await open(folder, directory);
	try {
		const stat = await root.stat({ bigint: true });
		return `${stat.dev}:${stat.ino}`;
	} finally {
		await root.close();
	}
}
export async function readWorkspaceFile(folder: string, pin: string, path: string) {
	const parts = fileParts(path);
	let dir = await open(folder, directory);
	try {
		const stat = await dir.stat({ bigint: true });
		if (`${stat.dev}:${stat.ino}` !== pin) throw new Error("Workspace changed");
		for (const part of parts.slice(0, -1)) {
			const next = await open(`/proc/self/fd/${dir.fd}/${part}`, directory);
			const old = dir;
			dir = next;
			await old.close();
		}
		const file = await open(
			`/proc/self/fd/${dir.fd}/${parts.at(-1)}`,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.nlink !== 1 || info.size > LIMIT) throw new Error("Not a small regular file");
			const bytes = Buffer.alloc(LIMIT + 1);
			let total = 0;
			while (total < bytes.length) {
				const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
				if (!bytesRead) break;
				total += bytesRead;
			}
			if (total > LIMIT || total !== info.size) throw new Error("File changed");
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total));
		} finally {
			await file.close();
		}
	} finally {
		await dir.close();
	}
}
