// Server-side Proxmox VE HTTP client, sequential batch runner, overview builder, and 59-workflow executor.
// Executes exclusively on the Pi Roam server via `node:http` / `node:https` so API tokens never enter
// worker memory, browser bundles, transcripts, or process command-line arguments.

import { setTimeout as delay } from "node:timers/promises";
import { invalid, type JsonValue } from "@earendil-works/pi-roam/v1";
import { runOutboundBatch } from "../../shared/outbound-http/batch.server.ts";
import {
	assertPublicDraftHost,
	type DraftAddressPin,
	type DraftDnsLookup,
	DraftProbePolicyError,
	prepareDraftPin,
} from "../../shared/outbound-http/draft.server.ts";
import { outboundLifetime, untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import {
	isTransientNetworkError,
	type OutboundHttpRequest,
	sendNodeHttp,
} from "../../shared/outbound-http/transport.server.ts";
import type { SavedConnectionDispatch } from "../../shared/saved-connection/guard.server.ts";
import {
	extractProxmoxHostLabel,
	isProxmoxWorkflowName,
	messages,
	normalizeProxmoxApiPath,
	normalizeProxmoxBaseUrl,
	PROXMOX_WORKFLOW_CAPABILITIES,
	type ProxmoxApiMethod,
	type ProxmoxBodyMode,
	type ProxmoxClusterOverview,
	type ProxmoxClusterSummary,
	type ProxmoxConnectionTestResult,
	type ProxmoxGuestSummary,
	type ProxmoxHealthStatus,
	type ProxmoxNodeSummary,
	type ProxmoxRequestCall,
	type ProxmoxRequestOutcome,
	type ProxmoxShellFamily,
	type ProxmoxSingleResponse,
	type ProxmoxStorageSummary,
	type ProxmoxWorkflowCall,
	type ProxmoxWorkflowName,
	type ProxmoxWorkflowResult,
	type ProxmoxWorkflowTarget,
} from "./contract.ts";
import { lifecycleGuest } from "./guest-lifecycle.ts";

export const DEFAULT_PROXMOX_POLL_MS = 1_500;
export const DEFAULT_PROXMOX_TIMEOUT_MS = 120_000;
export const DEFAULT_PROXMOX_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_PROXMOX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Aggregate cap on serialized response bodies retained by one raw-request batch. */
export const MAX_PROXMOX_BATCH_AGGREGATE_BYTES = 32 * 1024 * 1024;
/** Overall wall-clock deadline for one raw-request batch, including pauses and retries. */
export const MAX_PROXMOX_BATCH_DEADLINE_MS = 300_000;
/** Cap on any single retry wait, however large retry_delay_ms/backoff would make it. */
export const MAX_PROXMOX_RETRY_WAIT_MS = 30_000;
export const MAX_PROXMOX_QUERY_BYTES = 16 * 1024;
export const MAX_PROXMOX_BODY_BYTES = 1024 * 1024;

const RETRIABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

class ProxmoxRequestError extends Error {
	readonly retriable: boolean;
	readonly status: number | undefined;

	constructor(message: string, retriable: boolean, status?: number) {
		super(message);
		this.retriable = retriable;
		this.status = status;
	}
}

export interface ProxmoxAuthConfig {
	readonly baseUrl: string;
	readonly tokenId: string;
	readonly secret: string;
	readonly allowInsecureTls: boolean;
	readonly readOnly?: boolean;
	readonly allowDestructive?: boolean;
	/** Approve and start transport in the same saved connection queue turn. */
	readonly dispatch?: SavedConnectionDispatch;
	readonly beforeGuestLifecycle?: (vmid: number, signal: AbortSignal | undefined) => Promise<void>;
}

export interface ProxmoxLowLevelRequest extends OutboundHttpRequest {
	readonly method: ProxmoxApiMethod;
}

export interface ProxmoxLowLevelResponse {
	readonly status: number;
	readonly bodyText: string;
}

export type ProxmoxHttpTransport = (req: ProxmoxLowLevelRequest) => Promise<ProxmoxLowLevelResponse>;

export {
	DraftProbePolicyError,
	isPublicDraftAddress as isPublicProxmoxAddress,
} from "../../shared/outbound-http/draft.server.ts";

const DRAFT_POLICY_MESSAGE =
	"proxmox: testDraft only probes public hosts; save the cluster first and use Test connection for private, local, or single-label hosts";

/** Refuse a draft-probe target outside the public host policy. */
export function assertPublicProxmoxHost(baseUrl: string): void {
	assertPublicDraftHost(new URL(normalizeProxmoxBaseUrl(baseUrl)), DRAFT_POLICY_MESSAGE);
}

interface RequestOptions {
	readonly signal?: AbortSignal;
	readonly transport?: ProxmoxHttpTransport;
	readonly maxResponseBytes?: number;
	readonly requirePublicAddress?: boolean;
	readonly draftPin?: DraftAddressPin;
	readonly resolveDraftDns?: DraftDnsLookup;
	readonly check?: () => void;
	readonly onDispatch?: () => void;
}

/** Bound a caller-supplied query/body object by serialized size (and reject unserializable nesting). */
export function assertProxmoxJsonBounds(value: unknown, label: string, maxBytes: number): void {
	if (value === undefined) return;
	let serialized: string | undefined;
	try {
		serialized = typeof value === "string" ? value : JSON.stringify(value);
	} catch {
		throw invalid("args", `proxmox: ${label} is not serializable JSON within bounded nesting`);
	}
	if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") > maxBytes) {
		throw invalid("args", `proxmox: ${label} exceeds ${maxBytes} bytes serialized`);
	}
}

async function nodeHttpTransport(
	req: ProxmoxLowLevelRequest,
	maxBytes = MAX_PROXMOX_RESPONSE_BYTES,
): Promise<ProxmoxLowLevelResponse> {
	const { status, bytes } = await sendNodeHttp(req, {
		accepts: (status) => status >= 200 && status < 300,
		maxBytes,
		tooLarge: () => new ProxmoxRequestError(`Proxmox response exceeded ${MAX_PROXMOX_RESPONSE_BYTES} bytes.`, false),
		timedOut: () => new ProxmoxRequestError(`Proxmox request timed out after ${req.timeoutMs}ms.`, true),
	});
	return { status, bodyText: bytes.toString("utf8") };
}

let customTransport: ProxmoxHttpTransport | null = null;

export function setProxmoxTransportForTests(transport: ProxmoxHttpTransport | null): void {
	customTransport = transport;
}

function isScalar(value: unknown): value is string | number | boolean {
	return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function appendSearchParam(search: URLSearchParams, key: string, value: unknown): void {
	if (value === undefined || value === null) return;
	if (Array.isArray(value)) {
		for (const item of value) appendSearchParam(search, key, item);
		return;
	}
	if (isScalar(value)) {
		search.append(key, String(value));
		return;
	}
	search.append(key, JSON.stringify(value));
}

function toSearchParams(record: unknown): URLSearchParams {
	const search = new URLSearchParams();
	if (!record || typeof record !== "object" || Array.isArray(record)) return search;
	for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
		appendSearchParam(search, key, value);
	}
	return search;
}

function parseBodyText(text: string): JsonValue {
	const trimmed = text.trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed) as JsonValue;
	} catch {
		return trimmed;
	}
}

function makeSecretRedactor(config: ProxmoxAuthConfig): (text: string) => string {
	const secret = config.secret.trim();
	if (!secret) return (text) => text;
	const variants = new Set<string>();
	for (const value of [`PVEAPIToken=${config.tokenId.trim()}=${secret}`, secret]) {
		variants.add(value);
		variants.add(encodeURIComponent(value));
		variants.add(new URLSearchParams([["", value]]).toString().slice(1));
		variants.add(JSON.stringify(value).slice(1, -1));
	}
	const ordered = [...variants].sort((a, b) => b.length - a.length);
	return (text) => ordered.reduce((out, variant) => out.replaceAll(variant, "[REDACTED]"), text);
}

function redactJson(value: JsonValue, redact: (text: string) => string): JsonValue {
	if (typeof value === "string") return redact(value);
	if (value === null || typeof value !== "object") return value;
	// The parsed response is private to the client. Scrub strings and keys before returning it.
	const stack: object[] = [value];
	while (stack.length > 0) {
		const record = stack.pop()! as Record<string, JsonValue>;
		for (const [key, child] of Object.entries(record)) {
			const nextKey = Array.isArray(record) ? key : redact(key);
			if (child !== null && typeof child === "object") stack.push(child);
			const nextChild = typeof child === "string" ? redact(child) : child;
			if (nextKey === key && nextChild === child) continue;
			if (nextKey !== key) delete record[key];
			Object.defineProperty(record, nextKey, {
				value: nextChild,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
	}
	return value;
}

function assertRawRequestAllowed(config: ProxmoxAuthConfig, method: ProxmoxApiMethod): void {
	if (method === "GET") return;
	if (config.readOnly !== false) {
		throw invalid("args", "proxmox: cluster is in read-only mode", {
			message: messages.message("readOnlyBlocked"),
		});
	}
	if (config.allowDestructive !== true) {
		throw invalid("args", "proxmox: raw non-GET requests require allowDestructive", {
			message: messages.message("rawMutationBlocked"),
		});
	}
}

export interface ProxmoxApiRequestInput {
	readonly method: ProxmoxApiMethod;
	readonly path: string;
	readonly query?: unknown;
	readonly body?: unknown;
	readonly bodyMode?: ProxmoxBodyMode;
	readonly timeoutMs?: number;
}

interface PreparedRequest {
	readonly vmid?: number;
	readonly path: string;
	readonly request: ProxmoxLowLevelRequest;
}

function prepareRequest(config: ProxmoxAuthConfig, request: ProxmoxApiRequestInput): PreparedRequest {
	assertProxmoxJsonBounds(request.query, "query", MAX_PROXMOX_QUERY_BYTES);
	assertProxmoxJsonBounds(request.body, "body", MAX_PROXMOX_BODY_BYTES);
	if (config.readOnly !== false && request.method !== "GET") {
		throw invalid("args", "proxmox: cluster is in read-only mode", {
			message: messages.message("readOnlyBlocked"),
		});
	}

	const baseUrl = new URL(normalizeProxmoxBaseUrl(config.baseUrl));
	const path = normalizeProxmoxApiPath(request.path);
	const url = new URL(`${baseUrl.href}${path}`);
	if (url.origin !== baseUrl.origin || !url.pathname.startsWith(`${baseUrl.pathname}/`)) {
		throw invalid("args", "Proxmox API path must stay under the configured /api2/json endpoint.");
	}
	const encodedQuery = toSearchParams(request.query).toString();
	if (Buffer.byteLength(encodedQuery) > MAX_PROXMOX_QUERY_BYTES) {
		throw invalid("args", `proxmox: encoded query exceeds ${MAX_PROXMOX_QUERY_BYTES} bytes`);
	}
	url.search = encodedQuery;
	const timeoutMs = Math.min(
		120_000,
		Math.max(250, Math.trunc(request.timeoutMs ?? DEFAULT_PROXMOX_REQUEST_TIMEOUT_MS)),
	);

	const headers: Record<string, string> = {
		Authorization: `PVEAPIToken=${config.tokenId.trim()}=${config.secret.trim()}`,
		Accept: "application/json",
	};

	let encodedBody: string | undefined;
	if (request.body !== undefined) {
		if (request.bodyMode === "json") {
			headers["Content-Type"] = "application/json";
			encodedBody = JSON.stringify(request.body);
		} else {
			headers["Content-Type"] = "application/x-www-form-urlencoded";
			encodedBody = toSearchParams(request.body).toString();
		}
	}

	if (encodedBody !== undefined && Buffer.byteLength(encodedBody) > MAX_PROXMOX_BODY_BYTES) {
		throw invalid("args", `proxmox: encoded body exceeds ${MAX_PROXMOX_BODY_BYTES} bytes`);
	}
	return {
		path: path,
		vmid: config.beforeGuestLifecycle ? lifecycleGuest(request.method, path, request.body, request.query) : undefined,
		request: {
			method: request.method,
			url: url.href,
			headers,
			...(encodedBody !== undefined ? { body: encodedBody } : {}),
			allowInsecureTls: url.protocol === "https:" && config.allowInsecureTls === true,
			timeoutMs,
		},
	};
}

async function dispatchRequest(
	config: ProxmoxAuthConfig,
	prepared: PreparedRequest,
	options?: RequestOptions,
): Promise<ProxmoxSingleResponse> {
	options?.check?.();
	options?.signal?.throwIfAborted();
	const { request } = prepared;
	const transport =
		options?.transport ??
		customTransport ??
		((req) => nodeHttpTransport(req, Math.min(options?.maxResponseBytes ?? Infinity, MAX_PROXMOX_RESPONSE_BYTES)));
	// Probes supply one pin shared by all reads. A standalone guarded call owns its own pin.
	const scope =
		options?.requirePublicAddress && !options.draftPin
			? outboundLifetime(options.signal, { ms: request.timeoutMs, message: "Draft probe deadline exceeded." })
			: undefined;
	const signal = scope?.signal ?? options?.signal;
	try {
		const draftPin =
			options?.draftPin ??
			(scope
				? await prepareDraftPin(new URL(request.url), DRAFT_POLICY_MESSAGE, signal, options?.resolveDraftDns)
				: undefined);
		const start = () => {
			// Check again inside the gate: the approval may have waited for an edit or a record read.
			options?.check?.();
			scope?.check();
			signal?.throwIfAborted();
			options?.onDispatch?.();
			return sendPreparedRequest(config, prepared, transport, signal, draftPin);
		};
		const before =
			prepared.vmid === undefined || !config.beforeGuestLifecycle
				? undefined
				: () => config.beforeGuestLifecycle!(prepared.vmid!, signal);
		const response = await untilAborted(signal, () => (config.dispatch ? config.dispatch(start, before) : start()));
		scope?.check();
		options?.check?.();
		signal?.throwIfAborted();
		return response;
	} finally {
		scope?.close();
	}
}

async function sendPreparedRequest(
	config: ProxmoxAuthConfig,
	{ request, path }: PreparedRequest,
	transport: ProxmoxHttpTransport,
	signal: AbortSignal | undefined,
	draftPin: DraftAddressPin | undefined,
): Promise<ProxmoxSingleResponse> {
	let rawRes: ProxmoxLowLevelResponse;
	try {
		rawRes = await untilAborted(signal, () => transport({ ...request, signal, draftPin }));
	} catch (err) {
		signal?.throwIfAborted();
		if (err instanceof ProxmoxRequestError) throw err;
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (
			typeof code === "string" &&
			/^(?:CERT_|ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_VERIFY_LEAF_SIGNATURE$|UNABLE_TO_GET_ISSUER_CERT_LOCALLY$)/.test(
				code,
			)
		) {
			throw new ProxmoxRequestError("Proxmox TLS certificate verification failed.", false);
		}
		// Do not expose transport messages: proxies and HTTP parsers can include URL or header contents.
		throw new ProxmoxRequestError(
			"Proxmox HTTP request failed before a response was received.",
			isTransientNetworkError(err),
		);
	}

	signal?.throwIfAborted();
	// Never forward redirects or error bodies, which may echo the request or an upstream credential.
	if (rawRes.status < 200 || rawRes.status >= 300) {
		throw new ProxmoxRequestError(
			`Proxmox API ${request.method} failed with HTTP ${rawRes.status}.`,
			RETRIABLE_HTTP_STATUSES.has(rawRes.status),
			rawRes.status,
		);
	}

	const redact = makeSecretRedactor(config);
	return {
		status: rawRes.status,
		method: request.method,
		path: redact(path),
		body: redactJson(parseBodyText(rawRes.bodyText), redact),
	};
}

export async function requestProxmoxApi(
	config: ProxmoxAuthConfig,
	request: ProxmoxApiRequestInput,
	options?: RequestOptions,
): Promise<ProxmoxSingleResponse> {
	options?.signal?.throwIfAborted();
	return dispatchRequest(config, prepareRequest(config, request), options);
}

export async function executeProxmoxRequestCall(
	config: ProxmoxAuthConfig,
	call: ProxmoxRequestCall,
	options?: RequestOptions,
): Promise<ProxmoxRequestOutcome> {
	options?.signal?.throwIfAborted();
	const batchItems = call.requests ?? [];
	if (batchItems.length > 0) {
		if (batchItems.length > 50) throw invalid("args", "Proxmox batches are limited to 50 requests.");
		const redact = makeSecretRedactor(config);
		// Prepare and check the whole batch before the first dispatch, regardless of fail_fast.
		const items = batchItems.map((item) => {
			const method = item.method ?? "GET";
			assertRawRequestAllowed(config, method);
			const prepared = prepareRequest(config, {
				method,
				path: item.path,
				query: item.query,
				body: item.body,
				bodyMode: item.body_mode,
				timeoutMs: call.timeout_ms,
			});
			return {
				prepared,
				method,
				path: redact(prepared.path),
				label: item.label?.trim() ? redact(item.label.trim()) : null,
			};
		});
		return runOutboundBatch(items, {
			service: "Proxmox",
			signal: options?.signal,
			limits: {
				deadlineMs: MAX_PROXMOX_BATCH_DEADLINE_MS,
				aggregateBytes: MAX_PROXMOX_BATCH_AGGREGATE_BYTES,
				maxWaitMs: MAX_PROXMOX_RETRY_WAIT_MS,
			},
			pauseMs: Math.min(MAX_PROXMOX_RETRY_WAIT_MS, Math.max(0, Math.trunc(call.pause_ms ?? 0))),
			throttleMs: Math.min(MAX_PROXMOX_RETRY_WAIT_MS, Math.max(0, Math.trunc(call.throttle_ms ?? 250))),
			retries: Math.max(0, Math.min(5, Math.trunc(call.retries ?? 2))),
			retryDelayMs: Math.min(MAX_PROXMOX_RETRY_WAIT_MS, Math.max(0, Math.trunc(call.retry_delay_ms ?? 1_000))),
			backoffFactor: Math.min(10, Math.max(1, call.retry_backoff_factor ?? 2)),
			failFast: call.fail_fast !== false,
			dispatch: (item, attempt) => dispatchRequest(config, item.prepared, { ...options, ...attempt }),
			describeError: (error) => (error instanceof ProxmoxRequestError ? error : undefined),
		});
	}

	if (!call.path?.trim()) {
		throw invalid("args", "Provide `path` for a single Proxmox API request or `requests` for a batch.");
	}
	const method = call.method ?? "GET";
	assertRawRequestAllowed(config, method);
	const response = await requestProxmoxApi(
		config,
		{
			method,
			path: call.path,
			query: call.query,
			body: call.body,
			bodyMode: call.body_mode,
			timeoutMs: call.timeout_ms,
		},
		options,
	);
	return { mode: "single", ok: true, response };
}

// ── Payload helpers ──────────────────────────────────────────────────────────

function asObjectRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Proxmox API returned an invalid JSON payload for ${label}.`);
	}
	return value as Record<string, unknown>;
}

function unwrapProxmoxData(payload: unknown, label: string): unknown {
	const rec = asObjectRecord(payload, label);
	if (rec.errors || rec.error) {
		throw new Error(`Proxmox API returned an error payload for ${label}.`);
	}
	return rec.data ?? null;
}

function asFiniteNumber(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asNonNegativeInt(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
}

function cleanFormRecord(record: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined));
}

function decodeBase64IfValid(value: unknown): string {
	const text = typeof value === "string" ? value.trim() : "";
	if (!text) return "";
	const compact = text.replace(/\s+/g, "");
	if (!/^[A-Za-z0-9+/=]+$/.test(compact) || compact.length % 4 !== 0) {
		return text;
	}
	try {
		const decoded = Buffer.from(compact, "base64").toString("utf8");
		const reencoded = Buffer.from(decoded, "utf8").toString("base64").replace(/=+$/g, "");
		return reencoded === compact.replace(/=+$/g, "") ? decoded : text;
	} catch {
		return text;
	}
}

function buildGuestShellCommand(shellFamily: ProxmoxShellFamily, command: string, args: readonly string[]): string[] {
	if (shellFamily === "direct") {
		return [command, ...args];
	}
	if (shellFamily === "powershell") {
		const psQuote = (v: string) => `'${v.replaceAll("'", "''")}'`;
		return ["powershell", "-NoProfile", "-Command", `& ${[command, ...args].map(psQuote).join(" ")}`];
	}
	const shQuote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
	return ["sh", "-lc", `exec ${[command, ...args].map(shQuote).join(" ")}`];
}

// ── Live cluster overview & connection probing ───────────────────────────────

function summarizeClusterPayload(args: {
	checkedAt: number;
	versionData: Record<string, unknown>;
	statusRows: Record<string, unknown>[];
	resourceRows: Record<string, unknown>[];
}): {
	health: ProxmoxHealthStatus;
	nodes: ProxmoxNodeSummary[];
	guests: ProxmoxGuestSummary[];
	storages: ProxmoxStorageSummary[];
} {
	const pveVersion = typeof args.versionData.version === "string" ? args.versionData.version : null;
	const release = typeof args.versionData.release === "string" ? args.versionData.release : null;

	const clusterEntry = args.statusRows.find((r) => r.type === "cluster");
	const clusterName = clusterEntry && typeof clusterEntry.name === "string" ? clusterEntry.name : null;
	const quorum =
		clusterEntry &&
		(clusterEntry.quorate === 1 || clusterEntry.quorate === 0 || typeof clusterEntry.quorate === "boolean")
			? Boolean(clusterEntry.quorate)
			: null;

	const nodes: ProxmoxNodeSummary[] = [];
	const guests: ProxmoxGuestSummary[] = [];
	const storages: ProxmoxStorageSummary[] = [];

	for (const row of args.resourceRows) {
		const rowType = typeof row.type === "string" ? row.type : "";
		if (rowType === "node") {
			const nodeName = typeof row.node === "string" ? row.node : "";
			if (!nodeName) continue;
			nodes.push({
				node: nodeName,
				status: typeof row.status === "string" ? row.status : "unknown",
				cpuRatio: asFiniteNumber(row.cpu),
				maxCpu: asNonNegativeInt(row.maxcpu),
				memBytes: asFiniteNumber(row.mem),
				maxMemBytes: asFiniteNumber(row.maxmem),
				diskBytes: asFiniteNumber(row.disk),
				maxDiskBytes: asFiniteNumber(row.maxdisk),
				uptimeSeconds: asNonNegativeInt(row.uptime),
			});
		} else if (rowType === "qemu" || rowType === "lxc") {
			const vmid = asNonNegativeInt(row.vmid);
			const nodeName = typeof row.node === "string" ? row.node : "";
			if (!vmid || vmid < 1 || !nodeName) continue;
			guests.push({
				vmid,
				type: rowType,
				name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : `${rowType}-${vmid}`,
				node: nodeName,
				status: typeof row.status === "string" ? row.status : "unknown",
				template: row.template === 1 || row.template === true,
				tags: typeof row.tags === "string" && row.tags.trim() ? row.tags.trim() : null,
				cpuRatio: asFiniteNumber(row.cpu),
				maxCpu: asNonNegativeInt(row.maxcpu),
				memBytes: asFiniteNumber(row.mem),
				maxMemBytes: asFiniteNumber(row.maxmem),
				diskBytes: asFiniteNumber(row.disk),
				maxDiskBytes: asFiniteNumber(row.maxdisk),
				uptimeSeconds: asNonNegativeInt(row.uptime),
			});
		} else if (rowType === "storage") {
			const storageName = typeof row.storage === "string" ? row.storage : "";
			if (!storageName) continue;
			const nodeName = typeof row.node === "string" && row.node.trim() ? row.node.trim() : null;
			storages.push({
				id: typeof row.id === "string" ? row.id : `${nodeName ?? "cluster"}/${storageName}`,
				storage: storageName,
				node: nodeName,
				plugintype: typeof row.plugintype === "string" ? row.plugintype : null,
				status: typeof row.status === "string" ? row.status : "unknown",
				shared: row.shared === 1 || row.shared === true,
				content: typeof row.content === "string" ? row.content : null,
				diskBytes: asFiniteNumber(row.disk),
				maxDiskBytes: asFiniteNumber(row.maxdisk),
			});
		}
	}

	// Fallback if `/cluster/resources` was restricted by token ACLs while `/cluster/status` listed nodes.
	if (nodes.length === 0) {
		for (const row of args.statusRows) {
			if (row.type === "node" && typeof row.name === "string") {
				nodes.push({
					node: row.name,
					status: row.online === 1 || row.online === true ? "online" : "offline",
					cpuRatio: null,
					maxCpu: null,
					memBytes: null,
					maxMemBytes: null,
					diskBytes: null,
					maxDiskBytes: null,
					uptimeSeconds: null,
				});
			}
		}
	}

	nodes.sort((a, b) => a.node.localeCompare(b.node));
	guests.sort((a, b) => a.vmid - b.vmid);
	storages.sort((a, b) => a.storage.localeCompare(b.storage) || (a.node ?? "").localeCompare(b.node ?? ""));

	const vms = guests.filter((g) => g.type === "qemu");
	const lxcs = guests.filter((g) => g.type === "lxc");

	const health: ProxmoxHealthStatus = {
		state: "connected",
		checkedAt: args.checkedAt,
		pveVersion,
		release,
		clusterName,
		quorum,
		nodeCount: nodes.length,
		onlineNodeCount: nodes.filter((n) => n.status === "online").length,
		vmCount: vms.length,
		runningVmCount: vms.filter((g) => g.status === "running").length,
		lxcCount: lxcs.length,
		runningLxcCount: lxcs.filter((g) => g.status === "running").length,
		storageCount: storages.length,
		lastError: null,
	};

	return { health, nodes, guests, storages };
}

export async function probeProxmoxConnection(
	config: ProxmoxAuthConfig,
	options?: RequestOptions,
): Promise<{ readonly result: ProxmoxConnectionTestResult; readonly health: ProxmoxHealthStatus }> {
	const startedAt = Date.now();
	const scope = outboundLifetime(
		options?.signal,
		options?.requirePublicAddress ? { ms: 30_000, message: "Draft probe deadline exceeded." } : undefined,
	);
	try {
		const draftPin = options?.requirePublicAddress
			? await prepareDraftPin(
					new URL(normalizeProxmoxBaseUrl(config.baseUrl)),
					DRAFT_POLICY_MESSAGE,
					scope.signal,
					options.resolveDraftDns,
				)
			: undefined;
		const requestOptions = { ...options, signal: scope.signal, draftPin, check: scope.check };
		const optionalRead = () => {
			scope.check();
			return null;
		};
		const readAuth: ProxmoxAuthConfig = { ...config, readOnly: true };
		const versionRes = await requestProxmoxApi(readAuth, { method: "GET", path: "/version" }, requestOptions);
		const versionData = asObjectRecord(unwrapProxmoxData(versionRes.body, "/version") ?? {}, "/version");

		const [statusRes, resourcesRes] = await Promise.all([
			requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/status" }, requestOptions).catch(optionalRead),
			requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/resources" }, requestOptions).catch(optionalRead),
		]);

		scope.check();
		const statusData = statusRes ? unwrapProxmoxData(statusRes.body, "/cluster/status") : [];
		const resourcesData = resourcesRes ? unwrapProxmoxData(resourcesRes.body, "/cluster/resources") : [];

		const checkedAt = Date.now();
		const { health, guests } = summarizeClusterPayload({
			checkedAt,
			versionData,
			statusRows: Array.isArray(statusData) ? (statusData as Record<string, unknown>[]) : [],
			resourceRows: Array.isArray(resourcesData) ? (resourcesData as Record<string, unknown>[]) : [],
		});

		scope.check();
		return {
			health,
			result: {
				ok: true,
				checkedAt,
				latencyMs: Math.max(0, checkedAt - startedAt),
				pveVersion: health.pveVersion,
				release: health.release,
				clusterName: health.clusterName,
				quorum: health.quorum,
				nodeCount: health.nodeCount,
				guestCount: guests.length,
				error: null,
			},
		};
	} catch (err) {
		options?.signal?.throwIfAborted();
		if (err instanceof DraftProbePolicyError) throw err;
		const checkedAt = Date.now();
		const errorText = makeSecretRedactor(config)(err instanceof Error ? err.message : String(err));
		return {
			health: {
				state: "error",
				checkedAt,
				pveVersion: null,
				release: null,
				clusterName: null,
				quorum: null,
				nodeCount: 0,
				onlineNodeCount: 0,
				vmCount: 0,
				runningVmCount: 0,
				lxcCount: 0,
				runningLxcCount: 0,
				storageCount: 0,
				lastError: errorText,
			},
			result: {
				ok: false,
				checkedAt,
				latencyMs: Math.max(0, checkedAt - startedAt),
				pveVersion: null,
				release: null,
				clusterName: null,
				quorum: null,
				nodeCount: 0,
				guestCount: 0,
				error: errorText,
			},
		};
	} finally {
		scope.close();
	}
}

export async function fetchProxmoxClusterOverview(
	config: ProxmoxAuthConfig,
	baseSummary: Omit<ProxmoxClusterSummary, "status">,
	options?: {
		readonly signal?: AbortSignal;
		readonly transport?: ProxmoxHttpTransport;
		readonly requirePublicAddress?: boolean;
	},
): Promise<{ readonly overview: ProxmoxClusterOverview; readonly health: ProxmoxHealthStatus }> {
	const readAuth: ProxmoxAuthConfig = { ...config, readOnly: true };
	const [versionRes, statusRes, resourcesRes] = await Promise.all([
		requestProxmoxApi(readAuth, { method: "GET", path: "/version" }, options),
		requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/status" }, options).catch(() => null),
		requestProxmoxApi(readAuth, { method: "GET", path: "/cluster/resources" }, options),
	]);

	const versionData = asObjectRecord(unwrapProxmoxData(versionRes.body, "/version") ?? {}, "/version");
	const statusData = statusRes ? unwrapProxmoxData(statusRes.body, "/cluster/status") : [];
	const resourcesData = unwrapProxmoxData(resourcesRes.body, "/cluster/resources");
	const checkedAt = Date.now();
	const { health, nodes, guests, storages } = summarizeClusterPayload({
		checkedAt,
		versionData,
		statusRows: Array.isArray(statusData) ? (statusData as Record<string, unknown>[]) : [],
		resourceRows: Array.isArray(resourcesData) ? (resourcesData as Record<string, unknown>[]) : [],
	});

	return {
		health,
		overview: {
			summary: {
				...baseSummary,
				baseUrlHost: extractProxmoxHostLabel(config.baseUrl),
				status: health,
			},
			nodes,
			guests,
			storages,
		},
	};
}

// ── Curated Proxmox client & 59-workflow executor ────────────────────────────

// Proxmox UPIDs include the node, three hexadecimal fields, task type, ID and auth ID.
function taskNode(upid: string): string | undefined {
	if (upid.length > 512 || upid.trim() !== upid) return undefined;
	return /^UPID:([a-z0-9][a-z0-9.-]*):[a-f0-9]{8,}:[a-f0-9]{8,}:[a-f0-9]{8,}:[a-z0-9_-]+:[^:\s]*:[^:\s]+:$/i.exec(
		upid,
	)?.[1];
}

interface ProxmoxTaskStatus {
	readonly status: "stopped";
	readonly exitstatus: string | null;
}

type ProxmoxCompletedTask = ProxmoxTaskStatus & { readonly upid: string };

function isTaskWarning(exitstatus: string | null): boolean {
	return /^WARNINGS: [1-9]\d*$/.test(exitstatus ?? "");
}

export class ProxmoxClient {
	readonly #config: ProxmoxAuthConfig;
	readonly #completedTasks: ProxmoxCompletedTask[] = [];
	readonly #options?: {
		readonly signal?: AbortSignal;
		readonly transport?: ProxmoxHttpTransport;
		readonly requirePublicAddress?: boolean;
	};

	constructor(
		config: ProxmoxAuthConfig,
		options?: {
			readonly signal?: AbortSignal;
			readonly transport?: ProxmoxHttpTransport;
			readonly requirePublicAddress?: boolean;
		},
	) {
		this.#config = config;
		this.#options = options;
	}

	get completedTasks(): readonly ProxmoxCompletedTask[] {
		return this.#completedTasks;
	}

	async request(input: ProxmoxApiRequestInput, signal = this.#options?.signal): Promise<ProxmoxSingleResponse> {
		const response = await requestProxmoxApi(this.#config, input, { ...this.#options, signal });
		signal?.throwIfAborted();
		return response;
	}

	async getArray(path: string, query?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
		const res = await this.request({ method: "GET", path, ...(query ? { query } : {}) });
		const data = unwrapProxmoxData(res.body, res.path);
		return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
	}

	async getObject(
		path: string,
		query?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> {
		const res = await this.request({ method: "GET", path, ...(query ? { query } : {}) }, signal);
		const data = unwrapProxmoxData(res.body, res.path);
		return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
	}

	async submitMutation(
		method: ProxmoxApiMethod,
		path: string,
		expected: "task",
		options?: { query?: Record<string, unknown>; body?: Record<string, unknown>; bodyMode?: ProxmoxBodyMode },
	): Promise<string>;
	async submitMutation(
		method: ProxmoxApiMethod,
		path: string,
		expected: "task-or-null",
		options?: { query?: Record<string, unknown>; body?: Record<string, unknown>; bodyMode?: ProxmoxBodyMode },
	): Promise<string | null>;
	async submitMutation(
		method: ProxmoxApiMethod,
		path: string,
		expected: "task" | "task-or-null",
		options?: { query?: Record<string, unknown>; body?: Record<string, unknown>; bodyMode?: ProxmoxBodyMode },
	): Promise<string | null> {
		const res = await this.request({ method, path, ...options });
		const data = unwrapProxmoxData(res.body, res.path);
		if (typeof data === "string" && taskNode(data)) return data;
		if (expected === "task-or-null" && asObjectRecord(res.body, res.path).data === null) return null;
		throw new Error(
			`Proxmox API did not return ${expected === "task" ? "a task UPID" : "a task UPID or explicit null"} for ${res.path}.`,
		);
	}

	async #poll<T>(
		timeoutMs: number,
		pollMs: number,
		timeoutError: string,
		probe: (signal: AbortSignal) => Promise<T | null>,
	): Promise<T> {
		const controller = new AbortController();
		const parent = this.#options?.signal;
		const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
		signal.throwIfAborted();
		const timer = setTimeout(() => controller.abort(new Error(timeoutError)), timeoutMs);
		let cancel!: () => void;
		const cancelled = new Promise<never>((_, reject) => {
			cancel = () => reject(signal.reason);
			signal.addEventListener("abort", cancel, { once: true });
		});
		try {
			return await Promise.race([
				cancelled,
				(async () => {
					while (true) {
						signal.throwIfAborted();
						const result = await probe(signal);
						signal.throwIfAborted();
						if (result !== null) return result;
						await delay(pollMs, undefined, { signal });
					}
				})(),
			]);
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
		}
	}

	async waitForTask(
		node: string,
		upid: string,
		timeoutMs: number,
		pollMs: number,
		options?: { readonly expectSuccess?: boolean },
	): Promise<ProxmoxTaskStatus> {
		// For an inspection, use the requested node just like task.status and task.log.
		const inspect = options?.expectSuccess === false;
		const taskHost = inspect ? node : (taskNode(upid) ?? node);
		const task = await this.#poll<ProxmoxTaskStatus>(
			timeoutMs,
			pollMs,
			`Timed out waiting for the Proxmox task after ${timeoutMs}ms.`,
			async (signal) => {
				const data = await this.getObject(
					`/nodes/${encodeURIComponent(taskHost)}/tasks/${encodeURIComponent(upid)}/status`,
					undefined,
					signal,
				);
				if (data.status === "running") return null;
				if (data.status !== "stopped") throw new Error("Proxmox did not return a recognized task status.");
				const exitstatus = typeof data.exitstatus === "string" ? data.exitstatus : null;
				// Only task.wait (an inspection) accepts a failed or missing exit status.
				if (!inspect && exitstatus !== "OK" && !isTaskWarning(exitstatus)) {
					throw new Error(`Proxmox task failed (${exitstatus ?? "no exit status reported"}).`);
				}
				return { status: "stopped", exitstatus };
			},
		);
		if (!inspect) this.#completedTasks.push({ upid, ...task });
		return task;
	}

	async resolveGuestNode(kind: "qemu" | "lxc", vmid: number, explicitNode?: string): Promise<string> {
		if (explicitNode?.trim()) return explicitNode.trim();
		const resources = await this.getArray("/cluster/resources", { type: "vm" });
		const match = resources.find((r) => Number(r.vmid) === vmid && r.type === kind);
		if (!match || typeof match.node !== "string" || !match.node.trim()) {
			throw new Error(`Could not resolve Proxmox node for ${kind.toUpperCase()} ${vmid}.`);
		}
		return match.node.trim();
	}

	async getGuestStatus(kind: "qemu" | "lxc", node: string, vmid: number, signal?: AbortSignal) {
		const data = await this.getObject(
			`/nodes/${encodeURIComponent(node)}/${kind}/${vmid}/status/current`,
			undefined,
			signal,
		);
		const machine =
			typeof data["running-machine"] === "string"
				? data["running-machine"]
				: typeof data.machine === "string"
					? data.machine
					: null;
		return {
			name: typeof data.name === "string" ? data.name : null,
			vmid,
			node,
			status: typeof data.status === "string" ? data.status : null,
			qmpstatus: kind === "qemu" && typeof data.qmpstatus === "string" ? data.qmpstatus : null,
			uptime: asNonNegativeInt(data.uptime),
			agent: kind === "qemu" ? asNonNegativeInt(data.agent) : null,
			machine: kind === "qemu" ? machine : null,
			tags: typeof data.tags === "string" && data.tags.trim() ? data.tags.trim() : null,
			template: data.template === 1 || data.template === true,
		};
	}

	async waitForGuestState(
		kind: "qemu" | "lxc",
		node: string,
		vmid: number,
		target: ProxmoxWorkflowTarget,
		timeoutMs: number,
		pollMs: number,
	) {
		return this.#poll(
			timeoutMs,
			pollMs,
			`Timed out waiting for ${kind.toUpperCase()} ${vmid} to reach the requested state.`,
			async (signal) => {
				const status = await this.getGuestStatus(kind, node, vmid, signal);
				const statusOk = !target.status || status.status === target.status;
				const qmpOk = kind !== "qemu" || !target.qmpstatus || status.qmpstatus === target.qmpstatus;
				return statusOk && qmpOk ? status : null;
			},
		);
	}

	async startGuest(kind: "qemu" | "lxc", node: string, vmid: number, timeoutMs: number, pollMs: number) {
		const current = await this.getGuestStatus(kind, node, vmid);
		if (current.status === "running" && (kind !== "qemu" || current.qmpstatus === "running")) {
			return current;
		}
		const upid = await this.submitMutation(
			"POST",
			`/nodes/${encodeURIComponent(node)}/${kind}/${vmid}/status/start`,
			"task",
		);
		await this.waitForTask(node, upid, timeoutMs, pollMs);
		return this.waitForGuestState(
			kind,
			node,
			vmid,
			kind === "qemu" ? { status: "running", qmpstatus: "running" } : { status: "running" },
			timeoutMs,
			pollMs,
		);
	}

	async stopGuest(
		kind: "qemu" | "lxc",
		node: string,
		vmid: number,
		options: { force?: boolean; timeoutMs: number; pollMs: number },
	) {
		const current = await this.getGuestStatus(kind, node, vmid);
		if (current.status === "stopped") return current;

		const force = options.force === true;
		if (force)
			assertDestructiveTier(
				`${kind === "qemu" ? "vm" : "lxc"}.stop`,
				"a hard stop",
				this.#config.allowDestructive === true,
			);
		const operation = force ? "stop" : "shutdown";
		const upid = await this.submitMutation(
			"POST",
			`/nodes/${encodeURIComponent(node)}/${kind}/${vmid}/status/${operation}`,
			"task",
			!force && kind === "qemu" ? { query: { timeout: 60 } } : undefined,
		);
		// A failed, cancelled or inconclusive shutdown never becomes a new write.
		// Hard stop requires a separate explicit request (force=true).
		try {
			await this.waitForTask(node, upid, options.timeoutMs, options.pollMs);
			return await this.waitForGuestState(
				kind,
				node,
				vmid,
				{ status: "stopped" },
				options.timeoutMs,
				options.pollMs,
			);
		} catch (error) {
			this.#options?.signal?.throwIfAborted();
			if (force) throw error;
			throw new Error(
				`Graceful shutdown task failed for ${kind.toUpperCase()} ${vmid}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	async readRrdMetrics(
		scope: "node" | "vm" | "storage",
		path: string,
		queryInput: { timeframe?: string; cf?: string; metric?: string; metrics?: readonly string[] },
	) {
		const timeframe = queryInput.timeframe?.trim() || "hour";
		const cf = (queryInput.cf?.trim() || "AVERAGE").toUpperCase();
		const selected = new Set<string>();
		if (queryInput.metric?.trim()) selected.add(queryInput.metric.trim());
		for (const m of queryInput.metrics ?? []) {
			if (m.trim()) selected.add(m.trim());
		}

		const rows = await this.getArray(path, { timeframe, cf });
		const discovered = new Set<string>(selected);
		const points = rows.map((row) => {
			const point: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(row)) {
				if (key === "time") {
					point[key] = value;
					continue;
				}
				if (selected.size === 0 || selected.has(key)) {
					point[key] = value;
					discovered.add(key);
				}
			}
			return point;
		});

		return {
			source: "rrddata" as const,
			scope,
			timeframe,
			cf,
			metrics: [...discovered],
			points,
		};
	}
}

function requireVmid(vmid: number | undefined, workflow: ProxmoxWorkflowName): number {
	if (typeof vmid !== "number" || !Number.isSafeInteger(vmid) || vmid < 1) {
		throw invalid("args", `Workflow ${workflow} requires a positive integer \`vmid\`.`);
	}
	return vmid;
}

// ── Create-workflow config allowlists ────────────────────────────────────────
// `config` is caller-supplied form parameters. Without an allowlist it could
// override identity fields (vmid/name), smuggle restore-overwrite keys
// (archive+force) past the destructive backup.restore gate, or attach host
// resources (bind mounts, device passthrough, hookscripts, raw qemu args)
// under a merely-mutating workflow. Keys are therefore allowlisted per
// workflow, identity fields are applied after config so they win, and
// host-passthrough / backend-location keys require allowDestructive.

const STORAGE_CONFIG_ALLOWED = new Set([
	"bwlimit",
	"content",
	"disable",
	"format",
	"maxfiles",
	"nodes",
	"prune-backups",
	"shared",
]);
const STORAGE_CONFIG_DESTRUCTIVE = new Set([
	"authsupported",
	"base",
	"blocksize",
	"comstar_hg",
	"comstar_tg",
	"create-base-path",
	"create-subdirs",
	"datastore",
	"domain",
	"encryption-key",
	"export",
	"fingerprint",
	"is_mountpoint",
	"istgt",
	"keyring",
	"krbd",
	"lio_tgt",
	"master-pw",
	"mkdir",
	"monhost",
	"namespace",
	"options",
	"password",
	"path",
	"pool",
	"port",
	"preallocation",
	"saferemove",
	"server",
	"smbversion",
	"sparse",
	"subdir",
	"thinpool",
	"token",
	"username",
	"vgname",
	"zfs-base-path",
]);
const VM_CONFIG_ALLOWED = new Set([
	"acpi",
	"agent",
	"arch",
	"balloon",
	"bios",
	"boot",
	"bootdisk",
	"ciupgrade",
	"cipassword",
	"ciuser",
	"cores",
	"cpulimit",
	"cpuunits",
	"description",
	"freeze",
	"hotplug",
	"keyboard",
	"kvm",
	"localtime",
	"machine",
	"memory",
	"migrate_downtime",
	"migrate_speed",
	"name",
	"nameserver",
	"numa",
	"onboot",
	"ostype",
	"pool",
	"protection",
	"reboot",
	"scsihw",
	"searchdomain",
	"shares",
	"smbios1",
	"sockets",
	"spice_enhancements",
	"sshkeys",
	"startdate",
	"startup",
	"tablet",
	"tags",
	"tdf",
	"vcpus",
	"vga",
	"vmgenid",
	"watchdog",
]);
const VM_CONFIG_DESTRUCTIVE = new Set(["args", "audio0", "cicustom", "hookscript", "hugepages", "ivshmem", "template"]);
const LXC_CONFIG_ALLOWED = new Set([
	"arch",
	"cmode",
	"console",
	"cores",
	"cpulimit",
	"cpuunits",
	"description",
	"env",
	"hostname",
	"memory",
	"nameserver",
	"onboot",
	"ostype",
	"pool",
	"protection",
	"searchdomain",
	"startup",
	"swap",
	"tags",
	"timezone",
	"tty",
	"unprivileged",
]);
const LXC_CONFIG_DESTRUCTIVE = new Set(["entrypoint", "features", "hookscript"]);
const CONFIG_FORBIDDEN: Readonly<Record<string, ReadonlySet<string>>> = {
	"storage.create": new Set(["storage", "type"]),
	"vm.create": new Set([
		"archive",
		"delete",
		"force",
		"live-restore",
		"lock",
		"node",
		"revert",
		"skiplock",
		"storage",
		"unique",
		"vmid",
	]),
	"lxc.create": new Set([
		"archive",
		"delete",
		"force",
		"node",
		"password",
		"restore",
		"skiplock",
		"ssh-public-keys",
		"unique",
		"vmid",
	]),
};

type ProxmoxCreateWorkflow = "storage.create" | "vm.create" | "lxc.create";
const QEMU_DRIVE_SLOT = /^(?:ide[0-3]|sata[0-5]|scsi(?:[0-9]|[12][0-9]|30)|virtio(?:[0-9]|1[0-5]))$/;
const QEMU_CDROM_SLOT = /^(?:ide[0-3]|sata[0-5]|scsi(?:[0-9]|[12][0-9]|30))$/;
const STORAGE_ID = /^[a-z][a-z0-9_.-]*$/i;

function managedVolume(reference: string): { storage: string; volume: string } | null {
	const colon = reference.indexOf(":");
	if (colon < 0) return null;
	const storage = reference.slice(0, colon);
	const volume = reference.slice(colon + 1);
	if (!STORAGE_ID.test(storage) || !volume.split("/").every((part) => /^[a-z0-9_][a-z0-9_.+@:-]*$/i.test(part))) {
		return null;
	}
	return { storage, volume };
}

// PVE property strings have one default property (e.g. "file" for a QEMU
// drive). Classify the source, not other values such as an LXC guest mountpoint.
function parseReferenceProperties(value: string | number, defaultKey: string): Map<string, string> | null {
	if (typeof value !== "string" || /[\\\p{Cc}]/u.test(value)) return null;
	const properties = new Map<string, string>();
	for (const [index, raw] of value.split(",").entries()) {
		const option = raw.trim();
		const equals = option.indexOf("=");
		if (equals < 0 && index !== 0) return null;
		const key = equals < 0 ? defaultKey : option.slice(0, equals);
		const field = equals < 0 ? option : option.slice(equals + 1);
		if (!/^[a-z][a-z0-9_-]*$/.test(key) || !field || field !== field.trim() || properties.has(key)) return null;
		properties.set(key, field);
	}
	return properties;
}

function readCreateBoolean(workflow: ProxmoxCreateWorkflow, key: string, value: string | number): 0 | 1 {
	const text = String(value).trim();
	if (/^(?:1|on|yes|true)$/i.test(text)) return 1;
	if (/^(?:0|off|no|false)$/i.test(text)) return 0;
	throw invalid("args", `Workflow ${workflow} config '${key}' requires a Proxmox boolean.`);
}

function createReferenceTier(workflow: "vm.create" | "lxc.create", key: string, value: string | number) {
	const sourceKey = workflow === "vm.create" ? "file" : "volume";
	const properties = parseReferenceProperties(value, sourceKey);
	const source = properties?.get(sourceKey);
	if (!properties || !source || properties.has(workflow === "vm.create" ? "volume" : "file")) {
		throw invalid("args", `Workflow ${workflow} config '${key}' requires an unambiguous volume specification.`);
	}
	if (source.startsWith("/") || (workflow === "vm.create" && source === "cdrom")) return "destructive";
	// Use a positive managed-volume check so unrecognized sources never become
	// implicitly authorized. Proxmox still validates the backend-specific name.
	if (!managedVolume(source) && !(workflow === "vm.create" && source === "none")) {
		throw invalid("args", `Workflow ${workflow} config '${key}' requires a managed volume or an absolute host path.`);
	}
	const imported = properties.get("import-from");
	if (imported && !managedVolume(imported)) {
		if (imported.startsWith("/")) return "destructive";
		throw invalid("args", `Workflow ${workflow} config '${key}' has an invalid import source.`);
	}
	return "allowed";
}

function isCreateVolumeKey(workflow: ProxmoxCreateWorkflow, key: string): boolean {
	return workflow === "vm.create"
		? QEMU_DRIVE_SLOT.test(key) || key === "efidisk0" || key === "tpmstate0"
		: workflow === "lxc.create" && (key === "rootfs" || /^mp\d+$/.test(key));
}

function configKeyTier(
	workflow: ProxmoxCreateWorkflow,
	key: string,
	value: string | number,
): "allowed" | "destructive" | "unknown" {
	if (workflow === "storage.create") {
		if (STORAGE_CONFIG_ALLOWED.has(key)) return "allowed";
		if (STORAGE_CONFIG_DESTRUCTIVE.has(key)) return "destructive";
		return "unknown";
	}
	if (isCreateVolumeKey(workflow, key)) return createReferenceTier(workflow, key, value);
	if (workflow === "vm.create") {
		if (/^(?:hostpci|usb|serial|parallel)\d+$/.test(key)) return "destructive";
		if (/^(?:net|ipconfig|numa)\d+$/.test(key)) return "allowed";
		if (key === "cpu") {
			const cpu = parseReferenceProperties(value, "cputype");
			if (!cpu) throw invalid("args", "Workflow vm.create requires an unambiguous CPU specification.");
			return cpu.get("cputype")?.toLowerCase() === "host" ? "destructive" : "allowed";
		}
		if (key === "cicustom") {
			const files = parseReferenceProperties(value, "none");
			if (
				files &&
				[...files].every(
					([type, file]) =>
						/^(?:user|network|meta|vendor)$/.test(type) && managedVolume(file)?.volume.startsWith("snippets/"),
				)
			)
				return "allowed";
		}
		if (key === "rng0") {
			const source = parseReferenceProperties(value, "source")?.get("source");
			if (source === "/dev/random" || source === "/dev/urandom") return "allowed";
			return "destructive";
		}
		if (VM_CONFIG_ALLOWED.has(key)) return "allowed";
		if (VM_CONFIG_DESTRUCTIVE.has(key)) return "destructive";
		return "unknown";
	}
	if (key === "storage") {
		if (typeof value !== "string" || !STORAGE_ID.test(value)) {
			throw invalid("args", "Workflow lxc.create config 'storage' requires a managed storage ID.");
		}
		return "allowed";
	}
	if (/^dev\d+$/.test(key) || key.startsWith("lxc.")) return "destructive";
	if (/^net\d+$/.test(key)) return "allowed";
	if (key === "unprivileged" && value === 0) return "destructive";
	if (LXC_CONFIG_ALLOWED.has(key)) return "allowed";
	if (LXC_CONFIG_DESTRUCTIVE.has(key)) return "destructive";
	return "unknown";
}

export function sanitizeProxmoxCreateConfig(
	workflow: ProxmoxCreateWorkflow,
	config: Readonly<Record<string, unknown>> | undefined,
	allowDestructive: boolean,
	dedicated: Readonly<Record<string, string | number | boolean>> = {},
): Record<string, string | number> {
	const configKeys = Object.keys(config ?? {});
	if (configKeys.length > 64) throw invalid("args", `Workflow ${workflow} config is limited to 64 keys.`);
	for (const key of configKeys) {
		if (!/^[a-z][a-z0-9_.-]*$/.test(key)) {
			throw invalid("args", `Workflow ${workflow} config keys must be plain Proxmox parameter names.`);
		}
		if (CONFIG_FORBIDDEN[workflow]!.has(key)) {
			throw invalid(
				"args",
				`Workflow ${workflow} config must not set '${key}'; identity fields win and restores go through backup.restore.`,
			);
		}
	}
	const out: Record<string, string | number> = {};
	for (const [key, rawValue] of Object.entries({ ...config, ...dedicated })) {
		let value: string | number;
		if (typeof rawValue === "boolean") value = rawValue ? 1 : 0;
		else if (typeof rawValue === "number" && Number.isFinite(rawValue)) value = rawValue;
		else if (typeof rawValue === "string" && rawValue.length <= 8192) value = rawValue;
		else {
			throw invalid(
				"args",
				`Workflow ${workflow} config '${key}' must be a scalar string (<=8192 chars), number, or boolean.`,
			);
		}
		if (workflow === "lxc.create" && key === "unprivileged") value = readCreateBoolean(workflow, key, value);
		if (
			typeof value === "string" &&
			(isCreateVolumeKey(workflow, key) ||
				(workflow === "vm.create" && (key === "cpu" || key === "cicustom" || key === "rng0")) ||
				(workflow === "lxc.create" && key === "storage"))
		)
			value = value.trim();
		const tier = configKeyTier(workflow, key, value);
		if (tier === "unknown") throw invalid("args", `Workflow ${workflow} config key '${key}' is not allowlisted.`);
		if (tier === "destructive") assertDestructiveTier(workflow, `config key '${key}'`, allowDestructive);
		out[key] = value;
	}
	if (workflow === "lxc.create") out.unprivileged ??= 1;
	return out;
}

function assertDestructiveTier(workflow: string, what: string, allowDestructive: boolean): void {
	if (!allowDestructive) {
		throw invalid("args", `proxmox: ${what} in ${workflow} requires allowDestructive`, {
			message: messages.message("destructiveBlocked"),
		});
	}
}

function requireQemuSlot(raw: string, field: "slot" | "disk", workflow: ProxmoxWorkflowName): string {
	const slot = raw.trim();
	if (!(field === "slot" ? QEMU_CDROM_SLOT : QEMU_DRIVE_SLOT).test(slot)) {
		throw invalid("args", `Workflow ${workflow} received an unsupported QEMU ${field} identifier.`);
	}
	return slot;
}

function qemuIsoSpec(iso: string, workflow: "vm.create" | "vm.iso.attach", allowDestructive: boolean): string {
	if (!managedVolume(iso)?.volume.startsWith("iso/")) {
		if (!/^(?:cdrom|\/[^,=\\\p{Cc}]+)$/u.test(iso)) {
			throw invalid("args", `Workflow ${workflow} requires an ISO volume ID or an explicit host CD-ROM source.`);
		}
		assertDestructiveTier(workflow, "host CD-ROM access", allowDestructive);
	}
	return `${iso},media=cdrom`;
}

function requireLxcTemplate(template: string): string {
	if (!managedVolume(template)?.volume.startsWith("vztmpl/")) {
		throw invalid(
			"args",
			"Workflow lxc.create requires a managed container template (vztmpl); use backup.restore for backups.",
		);
	}
	return template;
}

function resolveRestoreGuestType(
	storage: string,
	archive: string,
	explicit: "qemu" | "lxc" | undefined,
): "qemu" | "lxc" {
	const parsed = managedVolume(archive);
	if (!parsed || parsed.storage !== storage || !parsed.volume.startsWith("backup/")) {
		throw invalid("args", "Workflow backup.restore requires a backup volume ID from the selected source storage.");
	}
	const volume = parsed.volume;
	const name = volume.slice(volume.lastIndexOf("/") + 1);
	const types = new Set<"qemu" | "lxc">();
	if (
		/^backup\/vm\/\d+\//.test(volume) ||
		/^vzdump-qemu-\d+-/.test(name) ||
		/\.vma(?:\.(?:gz|lzo|zst|bz2|xz))?$/.test(name)
	) {
		types.add("qemu");
	}
	if (
		/^backup\/ct\/\d+\//.test(volume) ||
		/^vzdump-lxc-\d+-/.test(name) ||
		/\.tar(?:\.(?:gz|lzo|zst|bz2|xz))?$/.test(name)
	) {
		types.add("lxc");
	}
	if (types.size > 1 || (explicit && types.size && !types.has(explicit))) {
		throw invalid("args", "Workflow backup.restore guest type does not match the backup volume ID.");
	}
	const type = explicit ?? [...types][0];
	if (type !== "qemu" && type !== "lxc") {
		throw invalid(
			"args",
			"Workflow backup.restore requires `guest_type` ('qemu' or 'lxc') when it cannot be inferred from backup_volid.",
		);
	}
	return type;
}

function requireField(value: string | undefined, field: string, workflow: ProxmoxWorkflowName): string {
	const trimmed = value?.trim() ?? "";
	if (!trimmed) {
		throw invalid("args", `Workflow ${workflow} requires \`${field}\`.`);
	}
	return trimmed;
}

function formatWorkflowSummary(
	workflow: ProxmoxWorkflowName,
	vmid?: number,
	node?: string,
	outcome: "submitted" | "completed" | "completed with warnings" = "completed",
): string {
	return `Proxmox workflow ${workflow}${vmid ? ` (guest ${vmid})` : ""}${node ? ` on ${node}` : ""} ${outcome}.`;
}

export async function runProxmoxWorkflow(
	config: ProxmoxAuthConfig,
	call: ProxmoxWorkflowCall,
	options?: {
		readonly signal?: AbortSignal;
		readonly transport?: ProxmoxHttpTransport;
		readonly requirePublicAddress?: boolean;
	},
): Promise<ProxmoxWorkflowResult> {
	if (!isProxmoxWorkflowName(call.workflow)) {
		throw invalid("args", `Unknown Proxmox workflow: ${String(call.workflow)}`);
	}
	const workflow = call.workflow;
	const spec = PROXMOX_WORKFLOW_CAPABILITIES[workflow];

	if (config.readOnly !== false && spec.mutating) {
		throw invalid("args", "proxmox: cluster is in read-only mode", {
			message: messages.message("readOnlyBlocked"),
		});
	}
	if (config.allowDestructive !== true && spec.destructive) {
		throw invalid("args", "proxmox: destructive workflows disabled", {
			message: messages.message("destructiveBlocked"),
		});
	}

	const client = new ProxmoxClient(config, options);
	const timeoutMs = call.timeout_ms ?? DEFAULT_PROXMOX_TIMEOUT_MS;
	const pollMs = call.poll_ms ?? DEFAULT_PROXMOX_POLL_MS;

	const redact = makeSecretRedactor(config);
	const finish = (
		result: unknown,
		meta?: { vmid?: number; node?: string; submitted?: boolean },
	): ProxmoxWorkflowResult => {
		const node = meta?.node ? redact(meta.node) : undefined;
		const outcome = meta?.submitted
			? "submitted"
			: client.completedTasks.some((task) => isTaskWarning(task.exitstatus))
				? "completed with warnings"
				: "completed";
		return {
			workflow,
			...(meta?.vmid !== undefined ? { vmid: meta.vmid } : {}),
			...(node ? { node } : {}),
			summary: formatWorkflowSummary(workflow, meta?.vmid, node, outcome),
			// Some workflows decode response data (such as guest-agent base64 output).
			result: redactJson((result ?? null) as JsonValue, redact),
		};
	};
	const finishGuest = (status: Awaited<ReturnType<ProxmoxClient["getGuestStatus"]>>, vmid: number, node: string) =>
		finish(client.completedTasks.length ? { ...status, tasks: client.completedTasks } : status, { vmid, node });

	switch (workflow) {
		case "cluster.status":
			return finish(await client.getArray("/cluster/status"));

		case "node.list":
			return finish(await client.getArray("/cluster/resources", { type: "node" }));

		case "node.inspect": {
			const node = requireField(call.node, "node", workflow);
			return finish(await client.getObject(`/nodes/${encodeURIComponent(node)}/status`), { node });
		}

		case "node.log": {
			const node = requireField(call.node, "node", workflow);
			const limit = call.lines ?? call.limit ?? 100;
			return finish(await client.getArray(`/nodes/${encodeURIComponent(node)}/syslog`, { limit }), { node });
		}

		case "node.reboot":
		case "node.shutdown": {
			const node = requireField(call.node, "node", workflow);
			const command = workflow === "node.reboot" ? "reboot" : "shutdown";
			const upid = await client.submitMutation("POST", `/nodes/${encodeURIComponent(node)}/status`, "task-or-null", {
				body: { command },
				bodyMode: "form",
			});
			return finish({ command, upid, wait_supported: false }, { node, submitted: true });
		}

		case "storage.list": {
			const node = call.node?.trim();
			const rows = node
				? await client.getArray(`/nodes/${encodeURIComponent(node)}/storage`)
				: await client.getArray("/cluster/resources", { type: "storage" });
			return finish(rows, node ? { node } : undefined);
		}

		case "storage.inspect": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const status = await client.getObject(
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/status`,
			);
			return finish({ storage, ...status }, { node });
		}

		case "storage.content.list": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const content = await client.getArray(
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content`,
				call.content?.trim() ? { content: call.content.trim() } : undefined,
			);
			return finish({ storage, content }, { node });
		}

		case "storage.create": {
			const storage = requireField(call.storage, "storage", workflow);
			const storageType = requireField(call.storage_type, "storage_type", workflow);
			if (!STORAGE_ID.test(storage) || !STORAGE_ID.test(storageType)) {
				throw invalid("args", "Workflow storage.create requires a storage ID and plugin type name.");
			}
			const result = await client.request({
				method: "POST",
				path: "/storage",
				body: cleanFormRecord({
					...sanitizeProxmoxCreateConfig("storage.create", call.config, config.allowDestructive === true),
					storage,
					type: storageType,
				}),
				bodyMode: "form",
			});
			unwrapProxmoxData(result.body, result.path);
			return finish({ storage, type: storageType, created: true });
		}

		case "storage.download_url": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const downloadUrl = requireField(call.download_url, "download_url", workflow);
			const filename = requireField(call.filename, "filename", workflow);
			const contentType =
				call.content?.trim() === "vztmpl" || call.content?.trim() === "import" ? call.content.trim() : "iso";
			const upid = await client.submitMutation(
				"POST",
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/download-url`,
				"task",
				{
					body: cleanFormRecord({
						url: downloadUrl,
						filename,
						content: contentType,
						...(call.checksum?.trim() ? { checksum: call.checksum.trim() } : {}),
						...(call.checksum_algorithm?.trim() ? { "checksum-algorithm": call.checksum_algorithm.trim() } : {}),
						...(call.compression?.trim() ? { compression: call.compression.trim() } : {}),
						...(typeof call.verify_certificates === "boolean"
							? { "verify-certificates": call.verify_certificates ? 1 : 0 }
							: {}),
					}),
					bodyMode: "form",
				},
			);
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish({ upid, task, storage, content_type: contentType, filename }, { node });
		}

		case "backup.list": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const backups = await client.getArray(
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/content`,
				{ content: "backup" },
			);
			return finish({ storage, backups }, { node });
		}

		case "backup.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const upid = await client.submitMutation("POST", `/nodes/${encodeURIComponent(node)}/vzdump`, "task", {
				body: cleanFormRecord({
					vmid,
					storage,
					...(call.mode?.trim() ? { mode: call.mode.trim() } : {}),
					...(call.compress?.trim() ? { compress: call.compress.trim() } : {}),
				}),
				bodyMode: "form",
			});
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish({ vmid, storage, upid, task }, { vmid, node });
		}

		case "backup.restore": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const archive = requireField(call.backup_volid, "backup_volid", workflow);
			const guestType = resolveRestoreGuestType(storage, archive, call.guest_type);
			const force = call.force === true;
			const targetStorage = call.target_storage?.trim() || null;
			if (targetStorage && !STORAGE_ID.test(targetStorage)) {
				throw invalid("args", "Workflow backup.restore requires a destination storage ID.");
			}
			const upid = await client.submitMutation("POST", `/nodes/${encodeURIComponent(node)}/${guestType}`, "task", {
				body: cleanFormRecord({
					vmid,
					...(guestType === "qemu" ? { archive } : { ostemplate: archive, restore: 1 }),
					...(force ? { force: 1 } : {}),
					...(targetStorage ? { storage: targetStorage } : {}),
				}),
				bodyMode: "form",
			});
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish(
				{
					vmid,
					guest_type: guestType,
					force,
					source_storage: storage,
					archive,
					target_storage: targetStorage,
					upid,
					task,
				},
				{ vmid, node },
			);
		}

		case "vm.resolve_node": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid);
			return finish({ vmid, node, type: "qemu" }, { vmid, node });
		}

		case "vm.status": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(await client.getGuestStatus("qemu", node, vmid), { vmid, node });
		}

		case "vm.inspect": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const [status, vmConfig] = await Promise.all([
				client.getGuestStatus("qemu", node, vmid),
				client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`),
			]);
			const machine = status.machine ?? (typeof vmConfig.machine === "string" ? vmConfig.machine : null);
			return finish(
				{ status: { ...status, machine }, config: vmConfig, is_microvm: machine === "microvm" },
				{ vmid, node },
			);
		}

		case "vm.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			const allowDestructive = config.allowDestructive === true;
			const iso = call.iso_volume?.trim();
			if (call.slot !== undefined && !iso)
				throw invalid("args", "Workflow vm.create requires iso_volume when slot is supplied.");
			const isoSlot = iso ? requireQemuSlot(call.slot ?? "ide2", "slot", workflow) : undefined;
			const body = {
				...sanitizeProxmoxCreateConfig(workflow, call.config, allowDestructive, {
					...(call.name?.trim() ? { name: call.name.trim() } : {}),
					...(call.memory ? { memory: call.memory } : {}),
					...(call.cores ? { cores: call.cores } : {}),
					...(call.sockets ? { sockets: call.sockets } : {}),
					...(call.ostype?.trim() ? { ostype: call.ostype.trim() } : {}),
					...(call.net0?.trim() ? { net0: call.net0.trim() } : {}),
					...(isoSlot && iso ? { [isoSlot]: qemuIsoSpec(iso, workflow, allowDestructive) } : {}),
				}),
				vmid,
			};
			const upid = await client.submitMutation("POST", `/nodes/${encodeURIComponent(node)}/qemu`, "task", {
				body,
				bodyMode: "form",
			});
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			const status = await client.getGuestStatus("qemu", node, vmid).catch(() => {
				options?.signal?.throwIfAborted();
				return { vmid, node };
			});
			return finish({ upid, task, vm: status }, { vmid, node });
		}

		case "vm.start": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finishGuest(await client.startGuest("qemu", node, vmid, timeoutMs, pollMs), vmid, node);
		}

		case "vm.stop": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finishGuest(
				await client.stopGuest("qemu", node, vmid, { force: call.force, timeoutMs, pollMs }),
				vmid,
				node,
			);
		}

		case "vm.resume": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const current = await client.getGuestStatus("qemu", node, vmid);
			if (current.status !== "running") {
				return finishGuest(await client.startGuest("qemu", node, vmid, timeoutMs, pollMs), vmid, node);
			}
			if (current.qmpstatus === "running") {
				return finishGuest(current, vmid, node);
			}
			const upid = await client.submitMutation(
				"POST",
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/resume`,
				"task",
			);
			await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finishGuest(
				await client.waitForGuestState(
					"qemu",
					node,
					vmid,
					{ status: "running", qmpstatus: "running" },
					timeoutMs,
					pollMs,
				),
				vmid,
				node,
			);
		}

		case "vm.restart": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			await client.stopGuest("qemu", node, vmid, { force: false, timeoutMs, pollMs });
			return finishGuest(await client.startGuest("qemu", node, vmid, timeoutMs, pollMs), vmid, node);
		}

		case "vm.ip": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const data = await client.getObject(
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/network-get-interfaces`,
			);
			const ifaces = Array.isArray(data.result) ? (data.result as Record<string, unknown>[]) : [];
			const addresses = new Set<string>();
			for (const iface of ifaces) {
				const ips = Array.isArray(iface["ip-addresses"])
					? (iface["ip-addresses"] as Record<string, unknown>[])
					: [];
				for (const entry of ips) {
					const ipType = typeof entry["ip-address-type"] === "string" ? entry["ip-address-type"] : "";
					const ip = typeof entry["ip-address"] === "string" ? entry["ip-address"].trim() : "";
					if (!ip || ip === "127.0.0.1" || ip === "::1") continue;
					if (ipType === "ipv4" || ipType === "ipv6") addresses.add(ip);
				}
			}
			return finish({ source: "qemu-guest-agent", addresses: [...addresses] }, { vmid, node });
		}

		case "vm.migrate": {
			const vmid = requireVmid(call.vmid, workflow);
			const targetNode = requireField(call.target_node, "target_node", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitMutation(
				"POST",
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/migrate`,
				"task",
				{
					body: cleanFormRecord({
						target: targetNode,
						...(call.target_storage?.trim() ? { targetstorage: call.target_storage.trim() } : {}),
						...(typeof call.online === "boolean" ? { online: call.online ? 1 : 0 } : {}),
						...(typeof call.with_local_disks === "boolean"
							? { "with-local-disks": call.with_local_disks ? 1 : 0 }
							: {}),
					}),
					bodyMode: "form",
				},
			);
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish({ upid, task, target_node: targetNode }, { vmid, node: targetNode });
		}

		case "vm.iso.attach":
		case "vm.iso.detach": {
			const vmid = requireVmid(call.vmid, workflow);
			const slot = requireQemuSlot(call.slot ?? "ide2", "slot", workflow);
			const iso =
				workflow === "vm.iso.attach"
					? qemuIsoSpec(
							requireField(call.iso_volume, "iso_volume", workflow),
							workflow,
							config.allowDestructive === true,
						)
					: null;
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const path = `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`;
			// The default view includes pending changes; current=1 shows active values.
			const [active, pending] = await Promise.all([client.getObject(path, { current: 1 }), client.getObject(path)]);
			const digest = active.digest;
			if (typeof digest !== "string" || !digest.trim() || pending.digest !== digest) {
				throw new Error(
					`Workflow ${workflow} requires the same VM configuration digest in the active and pending views.`,
				);
			}
			for (const drive of [active[slot], pending[slot]]) {
				if (
					drive !== undefined &&
					(typeof drive !== "string" || parseReferenceProperties(drive, "file")?.get("media") !== "cdrom")
				) {
					throw invalid(
						"args",
						`Workflow ${workflow} refuses to modify ${slot} because it is not a CD-ROM slot in both configuration views.`,
					);
				}
			}
			if (!iso && pending[slot] === undefined)
				return finish({ upid: null, task: null, config: pending }, { vmid, node });
			const upid = await client.submitMutation("PUT", path, "task-or-null", {
				body: { ...(iso ? { [slot]: iso } : { delete: slot }), digest },
				bodyMode: "form",
			});
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(path);
			return finish({ upid, task, config: updated }, { vmid, node });
		}

		case "vm.disk.resize": {
			const vmid = requireVmid(call.vmid, workflow);
			const disk = requireQemuSlot(requireField(call.disk, "disk", workflow), "disk", workflow);
			const size = requireField(call.size, "size", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitMutation(
				"PUT",
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/resize`,
				"task-or-null",
				{
					body: { disk, size },
					bodyMode: "form",
				},
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ result: upid, task, config: updated }, { vmid, node });
		}

		case "vm.disk.detach": {
			const vmid = requireVmid(call.vmid, workflow);
			const disk = requireQemuSlot(requireField(call.disk, "disk", workflow), "disk", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitMutation(
				"PUT",
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`,
				"task-or-null",
				{
					body: { delete: disk },
					bodyMode: "form",
				},
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ upid, task, config: updated }, { vmid, node });
		}

		case "vm.disk.remove": {
			const vmid = requireVmid(call.vmid, workflow);
			const disk = requireQemuSlot(requireField(call.disk, "disk", workflow), "disk", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitMutation(
				"PUT",
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/unlink`,
				"task-or-null",
				{
					body: cleanFormRecord({ idlist: disk, ...(call.force ? { force: 1 } : {}) }),
					bodyMode: "form",
				},
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			const updated = await client.getObject(`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`);
			return finish({ upid, task, config: updated }, { vmid, node });
		}

		case "vm.wait_state": {
			const vmid = requireVmid(call.vmid, workflow);
			const target = call.target ?? {};
			if (!target.status && !target.qmpstatus) {
				throw invalid("args", "Workflow vm.wait_state requires `target.status` or `target.qmpstatus`.");
			}
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(await client.waitForGuestState("qemu", node, vmid, target, timeoutMs, pollMs), { vmid, node });
		}

		case "vm.snapshot.list":
		case "lxc.snapshot.list": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const snapshots = await client.getArray(`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot`);
			return finish(snapshots, { vmid, node });
		}

		case "vm.snapshot.create":
		case "lxc.snapshot.create": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const snapname = requireField(call.snapshot_name, "snapshot_name", workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const upid = await client.submitMutation(
				"POST",
				`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot`,
				"task",
				{
					body: cleanFormRecord({
						snapname,
						...(call.description?.trim() ? { description: call.description.trim() } : {}),
					}),
					bodyMode: "form",
				},
			);
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish({ snapname, upid, task }, { vmid, node });
		}

		case "vm.snapshot.rollback":
		case "lxc.snapshot.rollback": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const snapname = requireField(call.snapshot_name, "snapshot_name", workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const upid = await client.submitMutation(
				"POST",
				`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot/${encodeURIComponent(snapname)}/rollback`,
				"task",
			);
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish({ snapname, upid, task }, { vmid, node });
		}

		case "vm.snapshot.delete":
		case "lxc.snapshot.delete": {
			const guestKind = workflow.startsWith("lxc.") ? "lxc" : "qemu";
			const vmid = requireVmid(call.vmid, workflow);
			const snapname = requireField(call.snapshot_name, "snapshot_name", workflow);
			const node = await client.resolveGuestNode(guestKind, vmid, call.node);
			const upid = await client.submitMutation(
				"DELETE",
				`/nodes/${encodeURIComponent(node)}/${guestKind}/${vmid}/snapshot/${encodeURIComponent(snapname)}`,
				"task",
			);
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish({ snapname, upid, task }, { vmid, node });
		}

		case "vm.clone": {
			const vmid = requireVmid(call.vmid, workflow);
			const newid = requireVmid(call.newid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitMutation(
				"POST",
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/clone`,
				"task",
				{
					body: cleanFormRecord({
						newid,
						...(call.new_name?.trim() ? { name: call.new_name.trim() } : {}),
						...(call.target_node?.trim() ? { target: call.target_node.trim() } : {}),
						...(call.target_storage?.trim() ? { storage: call.target_storage.trim() } : {}),
						...(typeof call.full === "boolean" ? { full: call.full ? 1 : 0 } : {}),
						...(call.description?.trim() ? { description: call.description.trim() } : {}),
					}),
					bodyMode: "form",
				},
			);
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			return finish({ upid, task, newid }, { vmid, node });
		}

		case "vm.template.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const upid = await client.submitMutation(
				"POST",
				`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/template`,
				"task-or-null",
			);
			const task = upid ? await client.waitForTask(node, upid, timeoutMs, pollMs) : null;
			return finish({ upid, task }, { vmid, node });
		}

		case "vm.agent.exec": {
			const vmid = requireVmid(call.vmid, workflow);
			const command = requireField(call.command, "command", workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const argv = buildGuestShellCommand(call.shell_family ?? "posix", command, call.command_args ?? []);
			const execRes = await client.request({
				method: "POST",
				path: `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/exec`,
				body: cleanFormRecord({
					command: argv,
					...(call.input_data ? { "input-data": call.input_data } : {}),
				}),
				bodyMode: "form",
			});
			const execPayload = unwrapProxmoxData(execRes.body, execRes.path);
			const pid =
				typeof execPayload === "number"
					? execPayload
					: typeof execPayload === "string"
						? Number(execPayload)
						: Number((execPayload as Record<string, unknown> | null)?.pid ?? Number.NaN);
			if (!Number.isFinite(pid) || pid <= 0) {
				throw new Error(`QEMU guest agent did not return a valid exec PID for VM ${vmid}.`);
			}

			const started = Date.now();
			while (Date.now() - started < timeoutMs) {
				options?.signal?.throwIfAborted();
				const statusData = await client.getObject(
					`/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/exec-status`,
					{ pid },
				);
				if (statusData.exited === true || statusData.exited === 1 || statusData.exited === "1") {
					return finish(
						{
							pid,
							exitcode: typeof statusData.exitcode === "number" ? statusData.exitcode : null,
							out_data: decodeBase64IfValid(statusData["out-data"]),
							err_data: decodeBase64IfValid(statusData["err-data"]),
						},
						{ vmid, node },
					);
				}
				await delay(pollMs, undefined, { signal: options?.signal });
			}
			throw new Error(`Timed out waiting for QEMU guest-agent exec PID ${pid} on VM ${vmid}.`);
		}

		case "vm.agent.osinfo":
		case "vm.agent.fsinfo":
		case "vm.agent.users": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			const endpoint =
				workflow === "vm.agent.osinfo" ? "get-osinfo" : workflow === "vm.agent.fsinfo" ? "get-fsinfo" : "get-users";
			const res = await client.request({
				method: "GET",
				path: `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/agent/${endpoint}`,
			});
			return finish(unwrapProxmoxData(res.body, res.path), { vmid, node });
		}

		case "lxc.resolve_node": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid);
			return finish({ vmid, node, type: "lxc" }, { vmid, node });
		}

		case "lxc.status": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			return finish(await client.getGuestStatus("lxc", node, vmid), { vmid, node });
		}

		case "lxc.inspect": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			const [status, lxcConfig] = await Promise.all([
				client.getGuestStatus("lxc", node, vmid),
				client.getObject(`/nodes/${encodeURIComponent(node)}/lxc/${vmid}/config`),
			]);
			return finish({ status, config: lxcConfig }, { vmid, node });
		}

		case "lxc.create": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = requireField(call.node, "node", workflow);
			const ostemplate = requireLxcTemplate(requireField(call.ostemplate, "ostemplate", workflow));
			const body = {
				...sanitizeProxmoxCreateConfig(workflow, call.config, config.allowDestructive === true, {
					...(call.hostname?.trim() ? { hostname: call.hostname.trim() } : {}),
					...(call.memory ? { memory: call.memory } : {}),
					...(call.cores ? { cores: call.cores } : {}),
					...(call.net0?.trim() ? { net0: call.net0.trim() } : {}),
					...(call.rootfs?.trim() ? { rootfs: call.rootfs.trim() } : {}),
					...(typeof call.unprivileged === "boolean" ? { unprivileged: call.unprivileged } : {}),
				}),
				ostemplate,
				...(call.password !== undefined ? { password: call.password } : {}),
				...(call.ssh_public_keys !== undefined ? { "ssh-public-keys": call.ssh_public_keys } : {}),
				vmid,
			};
			const upid = await client.submitMutation("POST", `/nodes/${encodeURIComponent(node)}/lxc`, "task", {
				body,
				bodyMode: "form",
			});
			const task = await client.waitForTask(node, upid, timeoutMs, pollMs);
			const status = await client.getGuestStatus("lxc", node, vmid).catch(() => {
				options?.signal?.throwIfAborted();
				return { vmid, node };
			});
			return finish({ upid, task, lxc: status }, { vmid, node });
		}

		case "lxc.start": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			return finishGuest(await client.startGuest("lxc", node, vmid, timeoutMs, pollMs), vmid, node);
		}

		case "lxc.stop": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			return finishGuest(
				await client.stopGuest("lxc", node, vmid, { force: call.force, timeoutMs, pollMs }),
				vmid,
				node,
			);
		}

		case "lxc.restart": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			await client.stopGuest("lxc", node, vmid, { force: false, timeoutMs, pollMs });
			return finishGuest(await client.startGuest("lxc", node, vmid, timeoutMs, pollMs), vmid, node);
		}

		case "lxc.ip": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("lxc", vmid, call.node);
			const rows = await client.getArray(`/nodes/${encodeURIComponent(node)}/lxc/${vmid}/interfaces`);
			const addresses = new Set<string>();
			for (const iface of rows) {
				for (const raw of [iface.inet, iface.inet6]) {
					if (typeof raw !== "string") continue;
					const ip = raw.split("/")[0]?.trim() ?? "";
					if (ip && ip !== "127.0.0.1" && ip !== "::1") addresses.add(ip);
				}
			}
			return finish({ source: "lxc-interfaces", addresses: [...addresses] }, { vmid, node });
		}

		case "task.list": {
			const node = requireField(call.node, "node", workflow);
			const rows = await client.getArray(`/nodes/${encodeURIComponent(node)}/tasks`, {
				limit: call.limit ?? 25,
				...(call.vmid ? { vmid: call.vmid } : {}),
			});
			return finish(rows, { node });
		}

		case "task.status": {
			const node = requireField(call.node, "node", workflow);
			const upid = requireField(call.upid, "upid", workflow);
			return finish(
				await client.getObject(`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`),
				{ node },
			);
		}

		case "task.log": {
			const node = requireField(call.node, "node", workflow);
			const upid = requireField(call.upid, "upid", workflow);
			return finish(
				await client.getArray(`/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/log`),
				{ node },
			);
		}

		case "task.wait": {
			const node = requireField(call.node, "node", workflow);
			const upid = requireField(call.upid, "upid", workflow);
			return finish(await client.waitForTask(node, upid, timeoutMs, pollMs, { expectSuccess: false }), { node });
		}

		case "metrics.node": {
			const node = requireField(call.node, "node", workflow);
			return finish(await client.readRrdMetrics("node", `/nodes/${encodeURIComponent(node)}/rrddata`, call), {
				node,
			});
		}

		case "metrics.vm": {
			const vmid = requireVmid(call.vmid, workflow);
			const node = await client.resolveGuestNode("qemu", vmid, call.node);
			return finish(
				await client.readRrdMetrics("vm", `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/rrddata`, call),
				{ vmid, node },
			);
		}

		case "metrics.storage": {
			const node = requireField(call.node, "node", workflow);
			const storage = requireField(call.storage, "storage", workflow);
			const rrd = await client.readRrdMetrics(
				"storage",
				`/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}/rrddata`,
				call,
			);
			return finish({ storage, ...rrd }, { node });
		}
	}
}
