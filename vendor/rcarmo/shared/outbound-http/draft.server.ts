import dns from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { untilAborted } from "./lifetime.server.ts";

export class DraftProbePolicyError extends Error {}

/** Conservative address allowlist for draft probes. It does not determine routing. */
export function isPublicDraftAddress(address: string): boolean {
	if (address.includes(":")) {
		if (!/^[\da-f:.]+$/i.test(address)) return false;
		let host: string;
		try {
			host = new URL(`https://[${address}]/`).hostname.replace(/^\[|\]$/g, "");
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

const PRIVATE_HOST_SUFFIXES = ["localhost", "local", "internal", "lan", "home.arpa", "ts.net", "onion"] as const;

function hostnameKey(hostname: string): string {
	return hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "")
		.toLowerCase();
}

export function assertPublicDraftHost(url: URL, message: string): void {
	const host = hostnameKey(url.hostname);
	const eligible = isIP(host)
		? isPublicDraftAddress(host)
		: host.length <= 253 &&
			host.includes(".") &&
			host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
			!PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
	if (!eligible) throw new DraftProbePolicyError(message);
}

export type DraftDnsLookup = (
	hostname: string,
	options: { all: true },
	callback: (error: NodeJS.ErrnoException | null, records: dns.LookupAddress[]) => void,
) => void;

export interface DraftAddressPin {
	readonly origin: string;
	readonly lookup: LookupFunction;
}

/** Resolve once before dispatch; only this probe's checked addresses can be returned to Node. */
export async function prepareDraftPin(
	url: URL,
	policyMessage: string,
	signal?: AbortSignal,
	resolve: DraftDnsLookup = dns.lookup,
): Promise<DraftAddressPin> {
	signal?.throwIfAborted();
	assertPublicDraftHost(url, policyMessage);
	const host = hostnameKey(url.hostname);
	const family = isIP(host);
	const results = family
		? [{ address: host, family }]
		: await untilAborted(
				signal,
				() =>
					new Promise<dns.LookupAddress[]>((ok, fail) => {
						// Use an absolute name to avoid resolver search domains.
						resolve(`${host}.`, { all: true }, (error, records) => {
							if (error) fail(new Error("Draft probe could not resolve the host."));
							else ok(records);
						});
					}),
			);
	signal?.throwIfAborted();
	if (
		results.length === 0 ||
		results.some(({ address, family }) => isIP(address) !== family || !isPublicDraftAddress(address))
	) {
		throw new DraftProbePolicyError(policyMessage);
	}
	const checked = results.map(({ address, family }) => ({ address, family }));
	return {
		origin: url.origin,
		lookup: (hostname, options, callback) => {
			if (signal?.aborted) return callback(new Error("Draft probe is no longer active."), "");
			if (hostnameKey(hostname) !== host) return callback(new Error("Draft probe host changed."), "");
			const candidates = checked.filter(({ family }) => !options.family || family === options.family);
			const first = candidates[0];
			if (!first) return callback(new Error("Draft probe DNS did not return the required address family."), "");
			if (options.all)
				return callback(
					null,
					candidates.map((record) => ({ ...record })),
				);
			callback(null, first.address, first.family);
		},
	};
}
