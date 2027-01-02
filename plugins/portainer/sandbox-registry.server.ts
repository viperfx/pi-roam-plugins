import { createHash } from "node:crypto";
import { type OutboundHttpRequest, sendNodeHttp } from "../../shared/outbound-http/transport.server.ts";
import { field, refused } from "./machine-policy.ts";
import type { stockTemplate } from "./sandbox-templates.ts";

export type StockTemplate = NonNullable<ReturnType<typeof stockTemplate>>;
export type DockerArch = "amd64" | "arm64";
export const REGISTRY = "registry-1.docker.io";
const TOKEN_ORIGIN = "https://auth.docker.io";
const MANIFEST = new Set([
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
]);
const INDEX = new Set([
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
]);
const ACCEPT = [...MANIFEST, ...INDEX].join(", ");
const MAX_COMPRESSED = 2 * 1024 ** 3;
const LAYER = new Set([
	"application/vnd.oci.image.layer.v1.tar",
	"application/vnd.oci.image.layer.v1.tar+gzip",
	"application/vnd.oci.image.layer.v1.tar+zstd",
	"application/vnd.docker.image.rootfs.diff.tar.gzip",
]);
const CONFIG = new Set(["application/vnd.oci.image.config.v1+json", "application/vnd.docker.container.image.v1+json"]);

const knownType = (types: Set<string>, value: unknown) => typeof value === "string" && types.has(value);

export const digestOf = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
export function digest(value: unknown): string {
	if (typeof value !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value) || value.length !== 71)
		throw refused("a full SHA-256 image digest is required");
	return value;
}

function declaredSize(value: unknown, limit: number) {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > limit)
		throw refused("a registry descriptor exceeded the preparation size limit");
	return value;
}

async function get(request: OutboundHttpRequest, limit: number) {
	const failure = () => refused("Docker Hub did not return a bounded public registry response");
	try {
		const { status, bytes } = await sendNodeHttp(request, {
			accepts: (code) => code === 200,
			maxBytes: limit,
			tooLarge: failure,
			timedOut: failure,
		});
		if (status !== 200) throw failure();
		return bytes;
	} catch {
		throw failure();
	}
}

function json(bytes: Buffer) {
	try {
		return field(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
	} catch {
		throw refused("Docker Hub did not return a supported registry document");
	}
}

/** No forwarded credentials or redirects. Only a fixed Docker Hub token service and manifest endpoint. */
export async function resolveStockImage(stock: StockTemplate, arch: DockerArch, signal: AbortSignal, read = get) {
	const options = { method: "GET", allowInsecureTls: false, timeoutMs: 6000, signal } as const;
	const scope = new URLSearchParams({ service: "registry.docker.io", scope: `repository:${stock.path}:pull` });
	const token = json(
		await read(
			{ ...options, url: `${TOKEN_ORIGIN}/token?${scope}`, headers: { Accept: "application/json" } },
			32 * 1024,
		),
	).token;
	if (typeof token !== "string" || token.length > 16384 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || /\s/.test(token))
		throw refused("Docker Hub did not return a public pull token");
	const readManifest = (selector: string) =>
		read(
			{
				...options,
				url: `https://${REGISTRY}/v2/${stock.path}/manifests/${encodeURIComponent(selector)}`,
				headers: { Accept: ACCEPT, Authorization: `Bearer ${token}` },
			},
			1024 * 1024,
		);
	const root = await readManifest(stock.selector);
	const rootDigest = digestOf(root);
	if (stock.selector.startsWith("sha256:") && rootDigest !== stock.selector)
		throw refused("Docker Hub returned a different digest than the selected pin");
	let manifest = json(root);
	let manifestDigest = rootDigest;
	if (manifest.schemaVersion !== 2) throw refused("the selected image has an unsupported registry schema");
	if (knownType(INDEX, manifest.mediaType)) {
		if (!Array.isArray(manifest.manifests) || manifest.manifests.length > 128)
			throw refused("the registry image index is too large or malformed");
		const matches = manifest.manifests.map(field).filter((entry) => {
			if (!knownType(MANIFEST, entry.mediaType) || !entry.platform) return false;
			const platform = field(entry.platform);
			return (
				platform.os === "linux" &&
				platform.architecture === arch &&
				(platform.variant === undefined || (arch === "arm64" && platform.variant === "v8")) &&
				platform["os.features"] === undefined &&
				platform["os.version"] === undefined
			);
		});
		if (matches.length !== 1) throw refused("the stock image has no unique manifest for this Linux architecture");
		const member = matches[0]!;
		if (member.urls !== undefined || member.data !== undefined)
			throw refused("the index refers to an external or inline platform manifest");
		manifestDigest = digest(member.digest);
		const size = declaredSize(member.size, 1024 * 1024);
		const bytes = await readManifest(manifestDigest);
		if (bytes.length !== size || digestOf(bytes) !== manifestDigest)
			throw refused("the platform manifest did not match the reviewed Docker Hub index");
		manifest = json(bytes);
		if (manifest.mediaType !== member.mediaType) throw refused("the platform manifest has the wrong media type");
	}
	if (manifest.schemaVersion !== 2 || !knownType(MANIFEST, manifest.mediaType))
		throw refused("the stock image did not resolve to a supported platform manifest");
	const config = field(manifest.config);
	if (!knownType(CONFIG, config.mediaType) || config.urls !== undefined || config.data !== undefined)
		throw refused("the platform manifest has an unsupported image config");
	const baseId = digest(config.digest);
	declaredSize(config.size, 1024 * 1024);
	if (!Array.isArray(manifest.layers) || manifest.layers.length < 1 || manifest.layers.length > 64)
		throw refused("the stock image has an unsupported number of layers");
	let downloadBytes = 0;
	for (const raw of manifest.layers) {
		const layer = field(raw);
		if (!knownType(LAYER, layer.mediaType) || layer.urls !== undefined || layer.data !== undefined)
			throw refused("the stock image refers to an unsupported or external layer");
		digest(layer.digest);
		downloadBytes += declaredSize(layer.size, MAX_COMPRESSED);
		if (downloadBytes > MAX_COMPRESSED) throw refused("the stock image exceeds the compressed layer limit");
	}
	return { manifestDigest, baseId, downloadBytes, pinned: `${stock.repository}@${manifestDigest}` };
}
