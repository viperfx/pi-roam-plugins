import { sendNodeHttp } from "../../shared/outbound-http/transport.server.ts";
import type { PortainerAuthConfig } from "./client.ts";
import { dockerRequest, inspectMachineHost } from "./machine-client.server.ts";
import { field, refused } from "./machine-policy.ts";
import { dockerRoute, verifiedBase } from "./machine-wire.server.ts";
import type { DockerArch, resolveStockImage, StockTemplate } from "./sandbox-registry.server.ts";

export const STOCK_SETUP_MS = 240_000;
const MAX_STREAM = 2 * 1024 * 1024;
const MAX_LINE = 64 * 1024;

export type StockHost = Awaited<ReturnType<typeof inspectStockHost>>;
export type ResolvedImage = Awaited<ReturnType<typeof resolveStockImage>>;

export function dockerArchitecture(value: unknown): DockerArch {
	if (value === "x86_64" || value === "amd64") return "amd64";
	if (value === "aarch64" || value === "arm64") return "arm64";
	throw refused("this Docker Engine does not report a supported Linux architecture");
}

export async function inspectStockHost(auth: PortainerAuthConfig, environment: number, signal: AbortSignal) {
	const { instance, backend, engine, architecture } = await inspectMachineHost(auth, environment, signal);
	return { instance, backend, engine, architecture: dockerArchitecture(architecture) };
}

export function sameStockHost(a: StockHost, b: StockHost) {
	return (
		a.instance === b.instance && a.backend === b.backend && a.engine === b.engine && a.architecture === b.architecture
	);
}

/** HTTP 200 is not success until the Docker progress stream finishes without an error. */
export function readPullProgress(bytes: Buffer): void {
	const invalid = () => refused("Docker returned incomplete or invalid pull progress");
	if (bytes.length > MAX_STREAM || bytes.at(-1) !== 10) throw invalid();
	let complete = false;
	for (let start = 0; start < bytes.length; ) {
		const end = bytes.indexOf(10, start);
		if (end < 0 || end - start > MAX_LINE) throw invalid();
		const line = bytes.subarray(start, end);
		start = end + 1;
		if (!line.length || (line.length === 1 && line[0] === 13)) continue;
		let record: Record<string, unknown>;
		try {
			record = field(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)));
		} catch {
			throw invalid();
		}
		if (Object.hasOwn(record, "error") || Object.hasOwn(record, "errorDetail"))
			throw refused("Docker reported an error during pull");
		if (
			typeof record.status === "string" &&
			/^Status: (Downloaded newer image|Image is up to date) for .+/.test(record.status)
		)
			complete = true;
	}
	if (!complete) throw invalid();
}

function emptyList(value: unknown) {
	return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function imageConfig(image: Record<string, unknown>) {
	const config = field(image.Config);
	if (
		!emptyList(config.OnBuild) ||
		(!emptyList(config.Volumes) && (Array.isArray(config.Volumes) || Object.keys(field(config.Volumes)).length))
	)
		throw refused("the stock image declares ONBUILD instructions or volumes; stock setup was stopped");
	return config;
}

export function reviewedBase(value: unknown, stock: StockTemplate, resolved: ResolvedImage, arch: DockerArch) {
	const image = field(value);
	const paths = new Set([
		stock.repository,
		stock.path,
		...(stock.path.startsWith("library/") ? [stock.path.slice(8)] : []),
	]);
	const expected = new Set(Array.from(paths, (path) => `${path}@${resolved.manifestDigest}`));
	if (
		image.Id !== resolved.baseId ||
		image.Os !== "linux" ||
		image.Architecture !== arch ||
		(image.Variant !== undefined && image.Variant !== "" && !(arch === "arm64" && image.Variant === "v8")) ||
		!Array.isArray(image.RepoDigests) ||
		!image.RepoDigests.some((value) => typeof value === "string" && expected.has(value))
	)
		throw refused("the pulled image did not match the reviewed Docker Hub digest, config ID and Linux platform");
	const config = imageConfig(image);
	// Strip every inherited environment entry from the stock container. In particular a
	// root setup exec must not inherit LD_PRELOAD, BASH_ENV, or a root/user-writable PATH.
	const env = config.Env ?? [];
	if (!Array.isArray(env) || env.length > 128) throw refused("the stock image has unsupported environment defaults");
	const keys = new Set<string>();
	for (const entry of env) {
		const key = typeof entry === "string" ? entry.split("=", 1)[0]! : "";
		if (key.trim() !== key || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key))
			throw refused("the stock image has unsupported environment defaults");
		keys.add(key);
	}
	return {
		imageId: resolved.baseId,
		unsetEnvironment: [...keys].filter((key) => key !== "PATH" && key !== "HOME"),
	};
}

/** No tag pull, import, build, commit, retries or Docker/registry credentials beyond the source API key. */
export async function pullStockImage(
	auth: PortainerAuthConfig,
	environment: number,
	host: StockHost,
	stock: StockTemplate,
	resolved: ResolvedImage,
	signal: AbortSignal,
	beforeStart: () => Promise<void>,
) {
	const route = dockerRoute(environment);
	const pull = new URLSearchParams({ fromImage: resolved.pinned, platform: `linux/${host.architecture}` });
	const send = async () => {
		try {
			const reply = await sendNodeHttp(
				{
					url: `${verifiedBase(auth)}${route}/images/create?${pull}`,
					method: "POST",
					headers: { "X-API-Key": auth.apiKey.trim(), Accept: "application/json" },
					allowInsecureTls: false,
					timeoutMs: STOCK_SETUP_MS,
					signal,
				},
				{
					accepts: (status) => status === 200,
					maxBytes: MAX_STREAM,
					tooLarge: () => refused("Docker pull progress exceeded its limit"),
					timedOut: () => refused("Docker pull did not finish in time"),
				},
			);
			if (reply.status !== 200) throw refused("Docker pull failed");
			readPullProgress(reply.bytes);
		} catch {
			throw refused(
				"Docker could not pull the pinned image. Check registry access and free disk space on the selected host; pulled layers may remain",
			);
		}
	};
	const direct = async () => {
		await beforeStart();
		return send();
	};
	await (auth.dispatch ? auth.dispatch(send, beforeStart) : direct());
	if (!sameStockHost(host, await inspectStockHost(auth, environment, signal)))
		throw refused("the selected Docker Engine changed during the pull");
	const { status, value } = await dockerRequest(auth, signal, `${route}/images/${resolved.pinned}/json`);
	if (status !== 200) throw refused("the pulled image could not be inspected on the Docker host");
	return reviewedBase(value, stock, resolved, host.architecture);
}
