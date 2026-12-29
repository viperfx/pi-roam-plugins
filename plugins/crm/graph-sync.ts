import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { archiveErrorText, confinedPath } from "./archive-paths.ts";

const GRAPH_ROOT = "https://graph.microsoft.com/v1.0";
const FOLDERS = ["sentitems", "inbox"] as const;
const PAGE_SIZE = 50;
const MAX_PAGES = 2_000;
export const GRAPH_PREVIEW_LIMIT = 100;
const runTokenProvider = promisify(execFile);

export type GraphMailFolder = (typeof FOLDERS)[number];

interface Recipient {
	emailAddress?: { name?: string; address?: string };
}

export interface GraphMailMessage {
	"@odata.type"?: string;
	"@odata.etag"?: string;
	id: string;
	parentFolderId?: string;
	internetMessageId?: string;
	conversationId?: string;
	createdDateTime?: string;
	lastModifiedDateTime?: string;
	receivedDateTime?: string;
	sentDateTime?: string;
	subject?: string;
	from?: Recipient;
	sender?: Recipient;
	toRecipients?: Recipient[];
	ccRecipients?: Recipient[];
	hasAttachments?: boolean;
}

export interface GraphSyncRule {
	name: string;
	addresses?: string[];
	domains?: string[];
	subjectIncludes?: string[];
}

export interface GraphSyncConfig {
	version: 1;
	since: string;
	outputDir: string;
	folders?: GraphMailFolder[];
	identities?: string[];
	maxMessages?: number;
	rules: GraphSyncRule[];
	auth: {
		tokenEnv?: string;
		tokenCommand?: string[];
	};
}

export interface GraphManifestEntry {
	graphImmutableId: string;
	internetMessageId: string | null;
	conversationId: string | null;
	etag: string | null;
	parentFolderId: string | null;
	folder: GraphMailFolder;
	subject: string;
	sentDateTime: string | null;
	receivedDateTime: string | null;
	lastModifiedDateTime: string | null;
	from: string | null;
	to: string[];
	cc: string[];
	hasAttachments: boolean;
	scopes: string[];
	file: string;
	bytes: number;
	sha256: string;
	exportedAt: string;
}

export interface GraphSyncManifest {
	schemaVersion: 1;
	source: "Microsoft Graph MIME";
	since: string;
	generatedAt: string;
	entries: GraphManifestEntry[];
}

export interface SelectedGraphMessage {
	folder: GraphMailFolder;
	message: GraphMailMessage;
	scopes: string[];
}

export interface GraphSyncResult {
	apply: boolean;
	configPath: string;
	outputDir: string;
	manifestPath: string;
	identities: string[];
	selected: number;
	byScope: Record<string, number>;
	exported: number;
	skipped: number;
	failed: number;
	files: string[];
	failures: { id: string; subject: string; error: string }[];
	previewHash: string;
	preview: Array<{ folder: GraphMailFolder; at: string | null; subject: string; scopes: string[] }>;
}

export interface GraphSyncOptions {
	apply?: boolean;
	fetch?: typeof fetch;
	token?: string;
	report?: (message: string) => void;
	signal?: AbortSignal;
	sleep?: (ms: number) => Promise<void>;
	/** Operator-staged root, for the server entry point. */
	root?: string;
	requireIdentity?: boolean;
	/** Validate the reviewed selection before creating any files or downloading MIME. */
	beforeExport?: (previewHash: string, selected: number) => void;
}

export function readGraphSyncConfig(configPath: string): GraphSyncConfig {
	const absolute = resolve(configPath);
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(absolute, "utf8"));
	} catch {
		// JSON parser diagnostics may include the operator's token provider arguments.
		throw new Error("Cannot read Graph sync config. Ask the operator to check graph.json.");
	}
	return validateGraphSyncConfig(parsed, dirname(absolute));
}

export function validateGraphSyncConfig(value: unknown, baseDir = process.cwd()): GraphSyncConfig {
	if (!value || typeof value !== "object") throw new Error("Graph sync config must be a JSON object");
	const raw = value as Record<string, unknown>;
	if (raw.version !== 1) throw new Error("Graph sync config version must be 1");
	const since = requiredString(raw.since, "since");
	const date = new Date(`${since}T00:00:00Z`);
	if (
		!/^\d{4}-\d{2}-\d{2}$/.test(since) ||
		!Number.isFinite(date.valueOf()) ||
		date.toISOString().slice(0, 10) !== since
	) {
		throw new Error("since must be a valid YYYY-MM-DD date");
	}
	const output = requiredString(raw.outputDir, "outputDir");
	const outputDir = isAbsolute(output) ? output : resolve(baseDir, output);
	const folderValues = raw.folders === undefined ? [...FOLDERS] : stringArray(raw.folders, "folders");
	if (!folderValues.length || folderValues.some((folder) => !FOLDERS.includes(folder as GraphMailFolder))) {
		throw new Error("folders must contain sentitems and/or inbox");
	}
	const identities = raw.identities === undefined ? [] : normalizeAddresses(stringArray(raw.identities, "identities"));
	const maxMessages = raw.maxMessages === undefined ? 500 : Number(raw.maxMessages);
	if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 5000) {
		throw new Error("maxMessages must be an integer from 1 to 5000");
	}
	if (!Array.isArray(raw.rules) || raw.rules.length === 0)
		throw new Error("rules must contain at least one selection rule");
	const names = new Set<string>();
	const rules = raw.rules.map((item, index) => {
		if (!item || typeof item !== "object") throw new Error(`rules[${index}] must be an object`);
		const rule = item as Record<string, unknown>;
		const name = requiredString(rule.name, `rules[${index}].name`);
		if (names.has(name)) throw new Error(`duplicate rule name: ${name}`);
		names.add(name);
		const addresses =
			rule.addresses === undefined ? [] : normalizeAddresses(stringArray(rule.addresses, `${name}.addresses`));
		const domains =
			rule.domains === undefined ? [] : stringArray(rule.domains, `${name}.domains`).map(normalizeDomain);
		const subjectIncludes =
			rule.subjectIncludes === undefined
				? []
				: stringArray(rule.subjectIncludes, `${name}.subjectIncludes`).map((text) => text.toLowerCase());
		if (!addresses.length && !domains.length && !subjectIncludes.length) {
			throw new Error(`rule ${name} needs addresses, domains or subjectIncludes`);
		}
		return { name, addresses, domains, subjectIncludes } satisfies GraphSyncRule;
	});
	if (!raw.auth || typeof raw.auth !== "object") throw new Error("auth must be an object");
	const authRaw = raw.auth as Record<string, unknown>;
	const ref = optionalString(authRaw.token);
	if (ref && !/^[!$].+/.test(ref)) throw new Error("auth.token must name $ENV or !executable");
	const tokenEnv = ref?.startsWith("$") ? ref.slice(1) : optionalString(authRaw.tokenEnv);
	if (tokenEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv))
		throw new Error("Invalid Graph token environment variable name");
	const tokenCommand = ref?.startsWith("!")
		? [ref.slice(1)]
		: authRaw.tokenCommand === undefined
			? undefined
			: stringArray(authRaw.tokenCommand, "auth.tokenCommand");
	if (!tokenEnv && !tokenCommand?.length) throw new Error("auth needs tokenEnv or tokenCommand");
	return {
		version: 1,
		since,
		outputDir,
		folders: [...new Set(folderValues)] as GraphMailFolder[],
		identities,
		maxMessages,
		rules,
		auth: { tokenEnv, tokenCommand },
	};
}

export function classifyGraphMessage(message: GraphMailMessage, rules: GraphSyncRule[]): string[] {
	const addresses = messageAddresses(message);
	const subject = String(message.subject ?? "").toLowerCase();
	return rules
		.filter((rule) => {
			if ((rule.addresses ?? []).some((candidate) => addresses.includes(candidate.toLowerCase()))) return true;
			if (
				(rule.domains ?? []).some((domain) =>
					addresses.some((candidate) => candidate.endsWith(`@${normalizeDomain(domain)}`)),
				)
			)
				return true;
			return (rule.subjectIncludes ?? []).some((part) => subject.includes(part.toLowerCase()));
		})
		.map((rule) => rule.name);
}

export function isGraphMailMessage(message: GraphMailMessage): boolean {
	if (
		String(message["@odata.type"] ?? "")
			.toLowerCase()
			.includes("eventmessage")
	)
		return false;
	if (!String(message.subject ?? "").trim()) return false;
	return Boolean(address(message.from) || address(message.sender));
}

export async function syncGraphMail(configPath: string, options: GraphSyncOptions = {}): Promise<GraphSyncResult> {
	const absoluteConfig = options.root ? confinedPath(options.root, configPath) : resolve(configPath);
	const config = readGraphSyncConfig(absoluteConfig);
	if (options.requireIdentity && !config.identities?.length)
		throw new Error("Register a CRM identity or configure Graph identities before apply");
	const outputDir = confinedPath(options.root ?? dirname(absoluteConfig), config.outputDir, true);
	const apply = options.apply ?? false;
	const fetchImpl = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: options.signal }));
	const report = options.report ?? (() => {});
	const token = options.token ?? (await resolveGraphToken(config, options.signal));
	if (!/^[!-~]+$/.test(token)) throw new Error("Graph token provider returned an invalid token");
	const deduped = new Map<string, SelectedGraphMessage>();

	for (const folder of config.folders ?? FOLDERS) {
		report(`CRM: listing Graph folder ${folder}…`);
		for await (const message of listFolder(folder, config, token, fetchImpl, sleep, options.signal)) {
			const scopes = classifyGraphMessage(message, config.rules);
			if (scopes.length && isGraphMailMessage(message)) deduped.set(message.id, { folder, message, scopes });
			if (deduped.size > (config.maxMessages ?? 500)) {
				throw new Error(
					`Selection found more messages than allowed, above maxMessages=${config.maxMessages}; narrow the rules or increase the explicit limit`,
				);
			}
		}
	}

	const rows = [...deduped.values()].sort(
		(a, b) =>
			messageTime(a.message).localeCompare(messageTime(b.message)) || a.message.id.localeCompare(b.message.id),
	);
	const byScope: Record<string, number> = Object.create(null);
	for (const row of rows) for (const scope of row.scopes) byScope[scope] = (byScope[scope] ?? 0) + 1;
	const manifestPath = confinedPath(outputDir, "manifest.json", true);
	const mailDir = confinedPath(outputDir, "mail", true);
	const previewHash = createHash("sha256")
		.update(
			JSON.stringify([
				"crm-graph-selection",
				outputDir,
				config.identities,
				rows.map(({ folder, message, scopes }) => [
					folder,
					message.id,
					message["@odata.etag"],
					message.lastModifiedDateTime,
					messageTime(message),
					message.subject,
					scopes,
				]),
			]),
		)
		.digest("hex");
	const result: GraphSyncResult = {
		apply,
		configPath: absoluteConfig,
		outputDir,
		manifestPath,
		identities: config.identities ?? [],
		selected: rows.length,
		byScope,
		exported: 0,
		skipped: 0,
		failed: 0,
		files: [],
		failures: [],
		previewHash,
		preview: rows.slice(0, GRAPH_PREVIEW_LIMIT).map(({ folder, message, scopes }) => ({
			folder,
			at: message.sentDateTime ?? message.receivedDateTime ?? null,
			subject: message.subject ?? "",
			scopes,
		})),
	};
	if (!apply) return result;
	options.beforeExport?.(previewHash, rows.length);
	options.signal?.throwIfAborted();

	mkdirSync(mailDir, { recursive: true, mode: 0o700 });
	const manifest = loadManifest(manifestPath, config.since);
	const prior = new Map(manifest.entries.map((entry) => [entry.graphImmutableId, entry]));
	for (const [index, item] of rows.entries()) {
		const message = item.message;
		const existing = prior.get(message.id);
		options.signal?.throwIfAborted();
		const relativeFile = existing?.file ?? `mail/${safeFilename(message)}`;
		if (!/^mail\/[A-Za-z0-9.-]+\.eml$/.test(relativeFile))
			throw new Error("Invalid MIME file path in Graph manifest");
		const file = confinedPath(outputDir, relativeFile, true);
		result.files.push(file);
		if (
			existing &&
			existing.etag === (message["@odata.etag"] ?? null) &&
			existing.lastModifiedDateTime === (message.lastModifiedDateTime ?? null) &&
			existsSync(file) &&
			createHash("sha256").update(readFileSync(file)).digest("hex") === existing.sha256
		) {
			result.skipped++;
			continue;
		}
		report(`CRM: exporting Graph message ${index + 1} of ${rows.length} — ${message.subject ?? "(no subject)"}…`);
		try {
			const response = await graphRequest(
				`${GRAPH_ROOT}/me/messages/${encodeURIComponent(message.id)}/$value`,
				token,
				fetchImpl,
				sleep,
				"message/rfc822",
				options.signal,
			);
			const raw = Buffer.from(await response.arrayBuffer());
			if (!raw.length) throw new Error("Graph returned an empty MIME message");
			writeExport(file, raw);
			prior.set(message.id, manifestEntry(item, relativeFile, raw));
			result.exported++;
			await sleep(150);
		} catch (error) {
			options.signal?.throwIfAborted();
			result.failed++;
			result.failures.push({
				id: message.id,
				subject: message.subject ?? "",
				error: archiveErrorText(error),
			});
		}
	}
	manifest.since = config.since;
	manifest.generatedAt = new Date().toISOString();
	manifest.entries = [...prior.values()].sort((a, b) =>
		String(a.sentDateTime ?? a.receivedDateTime).localeCompare(String(b.sentDateTime ?? b.receivedDateTime)),
	);
	writeExport(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	return result;
}

/** A partial MIME file or a half-written manifest must never be treated as an export. */
function writeExport(path: string, value: string | Buffer) {
	const pending = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(pending, value, { flag: "wx", mode: 0o600 });
		renameSync(pending, path);
	} finally {
		rmSync(pending, { force: true });
	}
}

async function resolveGraphToken(config: GraphSyncConfig, signal?: AbortSignal): Promise<string> {
	const envName = config.auth.tokenEnv;
	if (envName && process.env[envName]?.trim()) return process.env[envName]!.trim();
	const [command, ...args] = config.auth.tokenCommand ?? [];
	if (!command) throw new Error("Graph token is absent from the configured environment variable");
	let proc: { stdout: string };
	try {
		proc = await runTokenProvider(command, args, {
			encoding: "utf8",
			maxBuffer: 64 * 1024,
			timeout: 180_000,
			signal,
			windowsHide: true,
		});
	} catch {
		signal?.throwIfAborted();
		// Command arguments and output can contain credentials. Do not echo them.
		throw new Error("The configured Graph token command failed");
	}
	const lines = String(proc.stdout ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const token = lines.findLast((line) => line.startsWith("eyJ")) ?? lines.at(-1);
	if (!token) throw new Error("Graph token command returned no token");
	return token;
}

async function* listFolder(
	folder: GraphMailFolder,
	config: GraphSyncConfig,
	token: string,
	fetchImpl: typeof fetch,
	sleep: (ms: number) => Promise<void>,
	signal?: AbortSignal,
): AsyncGenerator<GraphMailMessage> {
	const field = folder === "sentitems" ? "sentDateTime" : "receivedDateTime";
	const filter = encodeURIComponent(`${field} ge ${config.since}T00:00:00Z`);
	const select = [
		"id",
		"parentFolderId",
		"internetMessageId",
		"conversationId",
		"createdDateTime",
		"lastModifiedDateTime",
		"receivedDateTime",
		"sentDateTime",
		"subject",
		"from",
		"sender",
		"toRecipients",
		"ccRecipients",
		"hasAttachments",
	].join(",");
	let url: string | null =
		`${GRAPH_ROOT}/me/mailFolders/${folder}/messages?$filter=${filter}&$select=${select}&$top=${PAGE_SIZE}`;
	let pages = 0;
	while (url) {
		if (++pages > MAX_PAGES) throw new Error("Graph scan exceeded 2,000 pages in one folder; narrow the date range");
		const response = await graphRequest(url, token, fetchImpl, sleep, "application/json", signal);
		const data = (await response.json()) as { value?: GraphMailMessage[]; "@odata.nextLink"?: string };
		yield* data.value ?? [];
		url = data["@odata.nextLink"] ?? null;
		if (url) await sleep(250);
	}
}

async function graphRequest(
	url: string,
	token: string,
	fetchImpl: typeof fetch,
	sleep: (ms: number) => Promise<void>,
	accept: string,
	signal?: AbortSignal,
): Promise<Response> {
	const target = new URL(url);
	if (
		target.origin !== new URL(GRAPH_ROOT).origin ||
		target.username ||
		target.password ||
		!target.pathname.startsWith("/v1.0/me/")
	) {
		throw new Error("Graph returned an unexpected mail URL");
	}
	for (let attempt = 1; attempt <= 4; attempt++) {
		const timeout = AbortSignal.timeout(60_000);
		let response: Response;
		try {
			response = await fetchImpl(url, {
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
				redirect: "error",
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: accept,
					Prefer: 'IdType="ImmutableId"',
				},
			});
		} catch {
			signal?.throwIfAborted();
			throw new Error("Graph mail request failed. Check connectivity and the token provider.");
		}
		if (response.status === 429 && attempt < 4) {
			const seconds = Number.parseInt(response.headers.get("Retry-After") ?? "5", 10);
			await response.body?.cancel();
			await sleep(Math.min(60, Math.max(1, Number.isNaN(seconds) ? 5 : seconds)) * 1000);
			continue;
		}
		if (response.status >= 500 && attempt < 4) {
			await response.body?.cancel();
			await sleep(attempt * 2000);
			continue;
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`Graph returned HTTP ${response.status}`);
		}
		return response;
	}
	throw new Error("Graph retries exhausted");
}

function loadManifest(path: string, since: string): GraphSyncManifest {
	if (!existsSync(path)) {
		return {
			schemaVersion: 1,
			source: "Microsoft Graph MIME",
			since,
			generatedAt: new Date().toISOString(),
			entries: [],
		};
	}
	const parsed = JSON.parse(readFileSync(path, "utf8")) as GraphSyncManifest;
	if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) throw new Error("Unsupported Graph manifest");
	return parsed;
}

function manifestEntry(item: SelectedGraphMessage, relativeFile: string, raw: Buffer): GraphManifestEntry {
	const message = item.message;
	return {
		graphImmutableId: message.id,
		internetMessageId: message.internetMessageId ?? null,
		conversationId: message.conversationId ?? null,
		etag: message["@odata.etag"] ?? null,
		parentFolderId: message.parentFolderId ?? null,
		folder: item.folder,
		subject: message.subject ?? "",
		sentDateTime: message.sentDateTime ?? null,
		receivedDateTime: message.receivedDateTime ?? null,
		lastModifiedDateTime: message.lastModifiedDateTime ?? null,
		from: address(message.from) ?? address(message.sender),
		to: (message.toRecipients ?? []).map(address).filter((value): value is string => Boolean(value)),
		cc: (message.ccRecipients ?? []).map(address).filter((value): value is string => Boolean(value)),
		hasAttachments: Boolean(message.hasAttachments),
		scopes: item.scopes,
		file: relativeFile.replaceAll("\\", "/"),
		bytes: raw.length,
		sha256: createHash("sha256").update(raw).digest("hex"),
		exportedAt: new Date().toISOString(),
	};
}

function safeFilename(message: GraphMailMessage): string {
	const time = Date.parse(messageTime(message));
	const iso = Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
	const stamp = iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
	const digest = createHash("sha256").update(message.id).digest("hex").slice(0, 20);
	return `${stamp}.${digest}.eml`;
}

function messageTime(message: GraphMailMessage): string {
	return message.sentDateTime ?? message.receivedDateTime ?? message.createdDateTime ?? "";
}

function messageAddresses(message: GraphMailMessage): string[] {
	return [
		address(message.from),
		address(message.sender),
		...(message.toRecipients ?? []).map(address),
		...(message.ccRecipients ?? []).map(address),
	].filter((value): value is string => Boolean(value));
}

function address(recipient?: Recipient): string | null {
	return recipient?.emailAddress?.address?.trim().toLowerCase() || null;
}

function normalizeAddresses(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))];
}

function normalizeDomain(value: string): string {
	return value.trim().toLowerCase().replace(/^@/, "");
}

function requiredString(value: unknown, name: string): string {
	const text = optionalString(value);
	if (!text) throw new Error(`${name} is required`);
	return text;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown, name: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
		throw new Error(`${name} must be an array of non-empty strings`);
	}
	return value.map((item) => item.trim());
}
