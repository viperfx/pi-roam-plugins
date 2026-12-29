// Derived SQLite FTS5 Markdown chunk index, fail-closed SHA-256 `source_stale` verifier,
// and 4-phase Dream consolidation engine (`Orient -> Signal -> Consolidate -> Prune & Index`).

import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { uuidv7, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import {
	DEFAULT_DREAM_PROMPT,
	DEFAULT_DREAM_SYNTHESIZER,
	type DreamChunkCitation,
	type DreamModelUsage,
	type DreamRunRecord,
	type DreamStatus,
	type DreamSynthesizerConfig,
	EMPTY_DREAM_MODEL_USAGE,
} from "./contract.ts";
import type { CumulativeDreamCounter, DreamSynthesizeOutcome, DreamTokenSpend } from "./synthesizer.ts";

const MAX_CHUNK_LINES = 48;
const MAX_RUN_RECORDS = 50;
const MAX_INDEX_FILES = 2000;
const MAX_INDEX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_INDEX_DEPTH = 12;
const MAX_INDEX_ENTRIES = 12_000;
const MAX_INDEX_CHUNKS = 30_000;
const MAX_SIGNALS_STORED = 10_000;
const MAX_SIGNALS_PER_RUN = 500;
const MAX_DIGEST_CHARS = 24_000;
const MAX_MANUAL_RUNS_PER_DAY = 12;

export class SourceStaleError extends Error {
	readonly code = "source_stale" as const;
	readonly chunkId: string;
	readonly path: string;

	constructor(chunkId: string, path: string, detail: string) {
		super(`source_stale: ${detail}`);
		this.name = "SourceStaleError";
		this.chunkId = chunkId;
		this.path = path;
	}
}

export function computeSha256Hex(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

export interface MarkdownChunkSlice {
	readonly chunkId: string;
	readonly path: string;
	readonly sourceRevision: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly text: string;
}

export type DreamSynthesizeFn = (args: {
	readonly choice: ModelChoice;
	readonly prompt: string;
	readonly dayIso: string;
	readonly timeStr: string;
	readonly signalsCount: number;
	readonly rawDigest: string;
}) => Promise<DreamSynthesizeOutcome>;

export interface DreamStoreHooks {
	/** Confinement root: notesDir must stay inside it (defaults to the initial notesDir's parent). */
	readonly notesRoot?: string | undefined;
	readonly synthesize?: DreamSynthesizeFn | undefined;
	readonly onModelCounter?: ((counter: CumulativeDreamCounter) => Promise<void> | void) | undefined;
}

/**
 * Splits a Markdown document into deterministic heading / paragraph-bounded chunks
 * preserving exact 1-based `startLine` and `endLine` numbers.
 */
export function chunkMarkdownDocument(relPath: string, content: string, maxChunks = Infinity): MarkdownChunkSlice[] {
	if (maxChunks <= 0) return [];
	const normalizedRel = relPath.split(sep).join("/");
	const sourceRevision = computeSha256Hex(content);
	const rawLines = content.split(/\r?\n/);
	// Drop a single trailing empty line produced by final newline without shifting line numbers.
	const lines = rawLines.length > 1 && rawLines.at(-1) === "" ? rawLines.slice(0, -1) : rawLines;
	if (lines.length === 0 || content.trim() === "") return [];

	const chunks: MarkdownChunkSlice[] = [];
	let startIdx = 0;

	const emitSlice = (fromIdx: number, toIdxInclusive: number) => {
		let s = fromIdx;
		let e = toIdxInclusive;
		while (s <= e && lines[s]?.trim() === "") s += 1;
		while (e >= s && lines[e]?.trim() === "") e -= 1;
		if (s > e) return;
		const startLine = s + 1;
		const endLine = e + 1;
		const text = lines.slice(s, e + 1).join("\n");
		const chunkHash = createHash("sha256")
			.update(`${normalizedRel}:${startLine}-${endLine}:${sourceRevision}`)
			.digest("hex")
			.slice(0, 12);
		chunks.push({
			chunkId: `${normalizedRel}#L${startLine}-L${endLine}@${chunkHash}`,
			path: normalizedRel,
			sourceRevision,
			startLine,
			endLine,
			text,
		});
	};

	for (let i = 1; i < lines.length; i += 1) {
		const line = lines[i]!;
		const isHeading = /^#{1,4}\s+\S/.test(line);
		const spanLen = i - startIdx;
		const isBlankBoundary = spanLen >= MAX_CHUNK_LINES && line.trim() === "";
		if (isHeading || isBlankBoundary) {
			emitSlice(startIdx, i - 1);
			if (chunks.length >= maxChunks) return chunks;
			startIdx = i;
		}
	}
	emitSlice(startIdx, lines.length - 1);

	return chunks;
}

function pathStat(path: string) {
	return lstatSync(path, { throwIfNoEntry: false });
}

function walkMarkdownFiles(rootDir: string, directoryIsSafe: (path: string) => void): string[] {
	const files: string[] = [];
	let remaining = MAX_INDEX_ENTRIES;
	const walk = (path: string, depth: number) => {
		if (depth > MAX_INDEX_DEPTH || remaining <= 0 || files.length >= MAX_INDEX_FILES) return;
		try {
			directoryIsSafe(path);
			const dir = opendirSync(path);
			try {
				while (remaining > 0 && files.length < MAX_INDEX_FILES) {
					const entry = dir.readSync();
					if (!entry) break;
					remaining -= 1;
					if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
					const full = join(path, entry.name);
					if (entry.isDirectory()) walk(full, depth + 1);
					else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
						files.push(relative(rootDir, full).split(sep).join("/"));
					}
				}
			} finally {
				dir.closeSync();
			}
		} catch {
			// An unreadable or detached subtree does not block the rest of the index.
		}
	};
	walk(rootDir, 0);
	return files.sort();
}

/** Read only a regular file, without following a link or allocating from an unchecked size. */
function readNote(full: string, limit = MAX_INDEX_FILE_BYTES): { text: string; bytes: number } {
	const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > limit) throw new Error("Not a supported Dream note");
		const buffer = Buffer.allocUnsafe(stat.size + 1);
		let size = 0;
		while (size < buffer.byteLength) {
			const count = readSync(fd, buffer, size, buffer.byteLength - size, null);
			if (!count) break;
			size += count;
		}
		if (size !== stat.size) throw new Error("The Dream note changed while reading");
		return { text: buffer.toString("utf8", 0, size), bytes: size };
	} finally {
		closeSync(fd);
	}
}

/** Stage a new private file and replace the old note atomically without following its name. */
function writeFileNoFollow(full: string, content: string, directoryIsSafe: (path: string) => void): void {
	const parent = dirname(full);
	directoryIsSafe(parent);
	const existing = pathStat(full);
	if (existing && !existing.isFile()) throw new Error("The Dream journal target is not a regular file");
	const tmp = join(parent, `.dream-${randomUUID()}.tmp`);
	let created = false;
	try {
		const fd = openSync(tmp, "wx", 0o600);
		created = true;
		try {
			writeFileSync(fd, content, "utf8");
		} finally {
			closeSync(fd);
		}
		directoryIsSafe(parent);
		renameSync(tmp, full);
		created = false;
	} finally {
		if (created) {
			try {
				unlinkSync(tmp);
			} catch {
				/* Leave a hidden staging file if cleanup is refused. */
			}
		}
	}
}

function sanitizeFtsQuery(raw: string): string {
	const tokens = raw
		.replace(/[^\p{L}\p{N}_-]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter((t) => t.length > 0);
	if (tokens.length === 0) return "";
	return tokens.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" AND ");
}

interface ChunkRow {
	chunk_id: string;
	rel_path: string;
	source_revision: string;
	start_line: number;
	end_line: number;
	body: string;
}

interface SignalRow {
	id: number;
	session: string;
	excerpt: string;
	timestamp_ms: number;
}

interface RunRow {
	run_id: string;
	trigger_kind: string;
	days_window: number;
	status: string;
	signals_processed: number;
	files_indexed: number;
	chunks_indexed: number;
	journal_path: string | null;
	started_at_ms: number;
	finished_at_ms: number;
	error: string | null;
	synthesized?: number | null;
	dream_tokens?: number | null;
}

interface ModelUsageAggregateRow {
	calls: number | null;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_tokens: number | null;
	cache_write_tokens: number | null;
	reasoning_tokens: number | null;
	total_tokens: number | null;
	cost_usd: number | null;
}

interface ModelCounterRow {
	counter_id: string;
	provider_ref: string;
	provider_kind: string | null;
	provider_name: string | null;
	model: string;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	reasoning_tokens: number;
	total_tokens: number;
	cost_usd: number;
	updated_at_ms: number;
}

export class DreamIndexStore {
	readonly #db: DatabaseSync;
	readonly #hooks: DreamStoreHooks;
	readonly #notesRoot: string;
	#notesDir: string;
	#storageNeedsReview = false;
	#runInFlight: Promise<{ readonly run: DreamRunRecord; readonly status: DreamStatus }> | null = null;

	constructor(dbPath: string, initialNotesDir: string, hooks: DreamStoreHooks = {}) {
		this.#hooks = hooks;
		this.#notesRoot = resolve(hooks.notesRoot ?? dirname(resolve(initialNotesDir)));
		this.#confineNotesDir(this.#notesRoot);
		mkdirSync(this.#notesRoot, { recursive: true });
		this.#confineNotesDir(this.#notesRoot);
		this.#notesDir = resolve(initialNotesDir);
		if (dbPath !== ":memory:") {
			const databaseDir = this.#confineNotesDir(dirname(resolve(dbPath)));
			mkdirSync(databaseDir, { recursive: true });
			this.#confineNotesDir(databaseDir);
			for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
				const entry = pathStat(path);
				if (entry && !entry.isFile()) throw new Error("The Dream index must use regular files in managed storage");
			}
		}
		this.#db = new DatabaseSync(dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL;");
		this.#db.exec("PRAGMA busy_timeout = 5000;");
		this.#migrate();
	}

	#migrate(): void {
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS dream_config (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS dream_chunks (
				chunk_id TEXT PRIMARY KEY,
				rel_path TEXT NOT NULL,
				source_revision TEXT NOT NULL,
				start_line INTEGER NOT NULL,
				end_line INTEGER NOT NULL,
				body TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_dream_chunks_path ON dream_chunks (rel_path);

			CREATE VIRTUAL TABLE IF NOT EXISTS dream_chunks_fts USING fts5(
				chunk_id UNINDEXED,
				rel_path,
				body
			);

			CREATE TABLE IF NOT EXISTS dream_signals (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session TEXT NOT NULL,
				excerpt TEXT NOT NULL,
				timestamp_ms INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_dream_signals_ts ON dream_signals (timestamp_ms ASC);

			CREATE TABLE IF NOT EXISTS dream_runs (
				run_id TEXT PRIMARY KEY,
				trigger_kind TEXT NOT NULL,
				days_window INTEGER NOT NULL,
				status TEXT NOT NULL,
				signals_processed INTEGER NOT NULL,
				files_indexed INTEGER NOT NULL,
				chunks_indexed INTEGER NOT NULL,
				journal_path TEXT,
				started_at_ms INTEGER NOT NULL,
				finished_at_ms INTEGER NOT NULL,
				error TEXT,
				synthesized INTEGER NOT NULL DEFAULT 0,
				dream_tokens INTEGER
			);
			CREATE INDEX IF NOT EXISTS idx_dream_runs_started ON dream_runs (started_at_ms DESC);

			CREATE TABLE IF NOT EXISTS dream_model_usage (
				counter_id TEXT PRIMARY KEY,
				provider_ref TEXT NOT NULL,
				provider_kind TEXT,
				provider_name TEXT,
				model TEXT NOT NULL,
				calls INTEGER NOT NULL DEFAULT 0,
				input_tokens INTEGER NOT NULL DEFAULT 0,
				output_tokens INTEGER NOT NULL DEFAULT 0,
				cache_read_tokens INTEGER NOT NULL DEFAULT 0,
				cache_write_tokens INTEGER NOT NULL DEFAULT 0,
				reasoning_tokens INTEGER NOT NULL DEFAULT 0,
				total_tokens INTEGER NOT NULL DEFAULT 0,
				cost_usd REAL NOT NULL DEFAULT 0,
				updated_at_ms INTEGER NOT NULL
			);
		`);

		// Seamless schema upgrade for pre-v0.2.0 `dream_runs` tables.
		const cols = new Set(
			(this.#db.prepare("PRAGMA table_info(dream_runs)").all() as Array<{ name: string }>).map((c) => c.name),
		);
		if (!cols.has("synthesized")) {
			this.#db.exec("ALTER TABLE dream_runs ADD COLUMN synthesized INTEGER NOT NULL DEFAULT 0;");
		}
		if (!cols.has("dream_tokens")) {
			this.#db.exec("ALTER TABLE dream_runs ADD COLUMN dream_tokens INTEGER;");
		}

		// Ensure persisted notesDir / autoDream defaults exist.
		const savedNotes = this.#getMeta("notes_dir");
		try {
			const active = this.#confineNotesDir(savedNotes ?? this.#notesDir);
			mkdirSync(active, { recursive: true });
			this.#notesDir = this.#confineNotesDir(active);
			if (!savedNotes) this.#setMeta("notes_dir", active);
		} catch {
			// Preserve the old setting and do not resume writes until the owner confirms a safe directory.
			this.#storageNeedsReview = true;
		}
		if (this.#getMeta("auto_dream_enabled") === null) {
			this.#setMeta("auto_dream_enabled", "true");
		}
	}

	close(): void {
		this.#db.close();
	}

	hasMeta(key: string): boolean {
		return this.#getMeta(key) !== null;
	}

	#getMeta(key: string): string | null {
		const row = this.#db.prepare("SELECT value FROM dream_config WHERE key = ?").get(key) as
			| { value: string }
			| undefined;
		return row?.value ?? null;
	}

	#setMeta(key: string, value: string): void {
		this.#db
			.prepare(
				"INSERT INTO dream_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(key, value);
	}

	get notesDir(): string {
		return this.#notesDir;
	}

	/** Resolves `candidate` inside the confinement root, refusing escapes and symlinked components. */
	#confineNotesDir(candidate: string): string {
		const resolved = resolve(candidate);
		if (resolved !== this.#notesRoot && !resolved.startsWith(this.#notesRoot + sep)) {
			throw new Error(`notesDir must stay inside ${this.#notesRoot}`);
		}
		let current = this.#notesRoot;
		for (const part of ["", ...relative(this.#notesRoot, resolved).split(sep).filter(Boolean)]) {
			current = join(current, part);
			const type = pathStat(current);
			if (type && !type.isDirectory())
				throw new Error("Dream notes must not traverse symlinks or non-directory entries");
		}
		return resolved;
	}

	synthesizer(): DreamSynthesizerConfig {
		const raw = this.#getMeta("synthesizer_json");
		if (!raw) return DEFAULT_DREAM_SYNTHESIZER;
		try {
			const parsed = JSON.parse(raw) as Partial<DreamSynthesizerConfig>;
			return {
				enabled: Boolean(parsed.enabled),
				model: parsed.model ?? null,
				prompt: typeof parsed.prompt === "string" && parsed.prompt.trim() ? parsed.prompt : DEFAULT_DREAM_PROMPT,
			};
		} catch {
			return DEFAULT_DREAM_SYNTHESIZER;
		}
	}

	setSynthesizer(config: DreamSynthesizerConfig): void {
		const normalized: DreamSynthesizerConfig = {
			enabled: Boolean(config.enabled),
			model: config.model ?? null,
			prompt: config.prompt.trim() || DEFAULT_DREAM_PROMPT,
		};
		this.#setMeta("synthesizer_json", JSON.stringify(normalized));
	}

	recordModelSpend(spend: DreamTokenSpend, nowMs = Date.now()): CumulativeDreamCounter {
		const counterId = `dream:consolidate:${spend.providerRef}:${spend.model}`;
		this.#db
			.prepare(
				`INSERT INTO dream_model_usage (
					counter_id, provider_ref, provider_kind, provider_name, model,
					calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
					reasoning_tokens, total_tokens, cost_usd, updated_at_ms
				) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(counter_id) DO UPDATE SET
					provider_kind = COALESCE(excluded.provider_kind, dream_model_usage.provider_kind),
					provider_name = COALESCE(excluded.provider_name, dream_model_usage.provider_name),
					calls = dream_model_usage.calls + 1,
					input_tokens = dream_model_usage.input_tokens + excluded.input_tokens,
					output_tokens = dream_model_usage.output_tokens + excluded.output_tokens,
					cache_read_tokens = dream_model_usage.cache_read_tokens + excluded.cache_read_tokens,
					cache_write_tokens = dream_model_usage.cache_write_tokens + excluded.cache_write_tokens,
					reasoning_tokens = dream_model_usage.reasoning_tokens + excluded.reasoning_tokens,
					total_tokens = dream_model_usage.total_tokens + excluded.total_tokens,
					cost_usd = dream_model_usage.cost_usd + excluded.cost_usd,
					updated_at_ms = excluded.updated_at_ms`,
			)
			.run(
				counterId,
				spend.providerRef,
				spend.providerKind ?? null,
				spend.providerName ?? null,
				spend.model,
				spend.input,
				spend.output,
				spend.cacheRead,
				spend.cacheWrite,
				spend.reasoning,
				spend.total,
				spend.costUSD,
				nowMs,
			);

		const row = this.#db
			.prepare("SELECT * FROM dream_model_usage WHERE counter_id = ?")
			.get(counterId) as unknown as ModelCounterRow;

		return {
			counterId: row.counter_id,
			providerRef: row.provider_ref,
			providerKind: row.provider_kind ?? undefined,
			providerName: row.provider_name ?? undefined,
			model: row.model,
			updatedAtMs: row.updated_at_ms,
			input: row.input_tokens,
			output: row.output_tokens,
			cacheRead: row.cache_read_tokens,
			cacheWrite: row.cache_write_tokens,
			reasoning: row.reasoning_tokens,
			total: row.total_tokens,
			costUSD: row.cost_usd,
		};
	}

	synthesizerUsage(): DreamModelUsage {
		const row = this.#db
			.prepare(
				`SELECT
					SUM(calls) AS calls,
					SUM(input_tokens) AS input_tokens,
					SUM(output_tokens) AS output_tokens,
					cache_read_tokens,
					SUM(cache_read_tokens) AS sum_cache_read,
					SUM(cache_write_tokens) AS sum_cache_write,
					SUM(reasoning_tokens) AS sum_reasoning,
					SUM(total_tokens) AS total_tokens,
					SUM(cost_usd) AS cost_usd
				 FROM dream_model_usage`,
			)
			.get() as
			| (ModelUsageAggregateRow & {
					sum_cache_read: number | null;
					sum_cache_write: number | null;
					sum_reasoning: number | null;
			  })
			| undefined;

		if (!row || row.calls === null) return EMPTY_DREAM_MODEL_USAGE;
		return {
			calls: Math.max(0, Math.trunc(row.calls ?? 0)),
			inputTokens: Math.max(0, Math.trunc(row.input_tokens ?? 0)),
			outputTokens: Math.max(0, Math.trunc(row.output_tokens ?? 0)),
			cacheReadTokens: Math.max(0, Math.trunc(row.sum_cache_read ?? 0)),
			cacheWriteTokens: Math.max(0, Math.trunc(row.sum_cache_write ?? 0)),
			reasoningTokens: Math.max(0, Math.trunc(row.sum_reasoning ?? 0)),
			totalTokens: Math.max(0, Math.trunc(row.total_tokens ?? 0)),
			costUSD: Math.max(0, Number(row.cost_usd ?? 0)),
		};
	}

	configure(opts: {
		readonly notesDir?: string;
		readonly autoDreamEnabled?: boolean;
		readonly synthesizer?: DreamSynthesizerConfig;
	}): DreamStatus {
		if (opts.notesDir?.trim()) {
			if (this.#runInFlight) throw new Error("Wait for the current Dream consolidation before changing storage");
			const next = this.#confineNotesDir(opts.notesDir.trim());
			mkdirSync(next, { recursive: true });
			this.#confineNotesDir(next);
			this.#notesDir = next;
			this.#setMeta("notes_dir", next);
			this.#storageNeedsReview = false;
			this.rebuildIndex();
		}
		if (opts.autoDreamEnabled !== undefined) {
			this.#setMeta("auto_dream_enabled", opts.autoDreamEnabled ? "true" : "false");
		}
		if (opts.synthesizer !== undefined) {
			this.setSynthesizer(opts.synthesizer);
		}
		return this.status();
	}

	/** Rebuilds the strictly-derived SQLite + FTS5 tables from authoritative Markdown files on disk. */
	rebuildIndex(nowMs = Date.now()): DreamStatus {
		if (this.#storageNeedsReview) return this.status();
		this.#confineNotesDir(this.#notesDir);
		const relFiles = walkMarkdownFiles(this.#notesDir, (path) => this.#confineNotesDir(path));

		// Read + chunk outside the transaction, skipping unreadable/oversized files,
		// so one bad file cannot abort or wedge the rebuild.
		const slicesByFile: MarkdownChunkSlice[][] = [];
		let totalBytes = 0;
		let chunks = 0;
		for (const rel of relFiles) {
			if (totalBytes >= MAX_INDEX_TOTAL_BYTES || chunks >= MAX_INDEX_CHUNKS) break;
			try {
				const full = join(this.#notesDir, rel);
				this.#confineNotesDir(dirname(full));
				const { text, bytes } = readNote(full, Math.min(MAX_INDEX_FILE_BYTES, MAX_INDEX_TOTAL_BYTES - totalBytes));
				totalBytes += bytes;
				const slices = chunkMarkdownDocument(rel, text, MAX_INDEX_CHUNKS - chunks);
				chunks += slices.length;
				slicesByFile.push(slices);
			} catch {
				// Skip notes that disappeared, changed or no longer fit the index budget.
			}
		}

		this.#db.exec("BEGIN IMMEDIATE;");
		try {
			this.#db.exec("DELETE FROM dream_chunks;");
			this.#db.exec("DELETE FROM dream_chunks_fts;");
			const insChunk = this.#db.prepare(
				"INSERT INTO dream_chunks (chunk_id, rel_path, source_revision, start_line, end_line, body) VALUES (?, ?, ?, ?, ?, ?)",
			);
			const insFts = this.#db.prepare("INSERT INTO dream_chunks_fts (chunk_id, rel_path, body) VALUES (?, ?, ?)");
			let chunkCount = 0;
			for (const slices of slicesByFile) {
				for (const s of slices) {
					insChunk.run(s.chunkId, s.path, s.sourceRevision, s.startLine, s.endLine, s.text);
					insFts.run(s.chunkId, s.path, s.text);
					chunkCount += 1;
				}
			}
			this.#setMeta("files_indexed", String(slicesByFile.length));
			this.#setMeta("chunks_indexed", String(chunkCount));
			this.#setMeta("last_indexed_at_ms", String(nowMs));
			this.#db.exec("COMMIT;");
		} catch (err) {
			try {
				this.#db.exec("ROLLBACK;");
			} catch {
				// Ignore rollback error.
			}
			throw err;
		}
		return this.status();
	}

	/** Verifies the underlying Markdown file on disk still matches `row.source_revision` (and optional `expectedRevision`). */
	#verifyLiveChunk(row: ChunkRow, expectedRevision?: string): DreamChunkCitation {
		let liveContent: string;
		try {
			if (this.#storageNeedsReview) throw new Error("Dream storage needs review");
			const fullPath = resolve(this.#notesDir, row.rel_path);
			if (!fullPath.startsWith(this.#notesDir + sep)) throw new Error("Note is outside current storage");
			this.#confineNotesDir(dirname(fullPath));
			liveContent = readNote(fullPath).text;
		} catch {
			throw new SourceStaleError(
				row.chunk_id,
				row.rel_path,
				`File "${row.rel_path}" is not available in the active notes directory.`,
			);
		}
		const liveRev = computeSha256Hex(liveContent);
		if (liveRev !== row.source_revision) {
			throw new SourceStaleError(
				row.chunk_id,
				row.rel_path,
				`File "${row.rel_path}" changed on disk (indexed ${row.source_revision}, current ${liveRev}). Rebuild the index.`,
			);
		}
		if (expectedRevision !== undefined && expectedRevision !== liveRev) {
			throw new SourceStaleError(
				row.chunk_id,
				row.rel_path,
				`Requested revision ${expectedRevision} does not match current ${liveRev}.`,
			);
		}
		return {
			chunkId: row.chunk_id,
			sourceRevision: row.source_revision,
			path: row.rel_path,
			startLine: row.start_line,
			endLine: row.end_line,
			text: row.body,
		};
	}

	queryNotes(query: string, limit = 10): DreamChunkCitation[] {
		if (this.#storageNeedsReview) return [];
		const capped = Math.max(1, Math.min(50, limit));
		const ftsExpr = sanitizeFtsQuery(query);
		if (!ftsExpr) return [];

		const rows = this.#db
			.prepare(
				`SELECT c.chunk_id, c.rel_path, c.source_revision, c.start_line, c.end_line, c.body
				 FROM dream_chunks_fts f
				 JOIN dream_chunks c ON c.chunk_id = f.chunk_id
				 WHERE dream_chunks_fts MATCH ?
				 ORDER BY bm25(dream_chunks_fts) ASC
				 LIMIT ?`,
			)
			.all(ftsExpr, capped * 4) as unknown as ChunkRow[];

		// Filter stale hits instead of failing the whole query on one edited file.
		const verified: DreamChunkCitation[] = [];
		for (const row of rows) {
			if (verified.length >= capped) break;
			try {
				verified.push(this.#verifyLiveChunk(row));
			} catch (err) {
				if (!(err instanceof SourceStaleError)) throw err;
			}
		}
		return verified;
	}

	getNoteChunk(chunkId: string, expectedRevision?: string): DreamChunkCitation {
		const row = this.#db
			.prepare(
				"SELECT chunk_id, rel_path, source_revision, start_line, end_line, body FROM dream_chunks WHERE chunk_id = ?",
			)
			.get(chunkId) as ChunkRow | undefined;
		if (!row) {
			throw new SourceStaleError(chunkId, "", `Chunk "${chunkId}" is not in the current index.`);
		}
		return this.#verifyLiveChunk(row, expectedRevision);
	}

	recordSignal(session: string, excerpt: string, timestampMs = Date.now()): void {
		const trimmed = excerpt.trim().slice(0, 1200);
		if (!trimmed) return;
		const clamped = Math.max(0, Math.min(timestampMs, Date.now()));
		this.#db
			.prepare("INSERT INTO dream_signals (session, excerpt, timestamp_ms) VALUES (?, ?, ?)")
			.run(session, trimmed, clamped);
		this.#db
			.prepare(
				"DELETE FROM dream_signals WHERE id <= (SELECT id FROM dream_signals ORDER BY id DESC LIMIT 1 OFFSET ?)",
			)
			.run(MAX_SIGNALS_STORED);
	}

	/**
	 * Executes 4-phase Dream consolidation (`Orient -> Signal -> Consolidate -> Prune & Index`).
	 * Skips automatically (`skipped_no_activity`) when no session signals arrived since `lastDreamAtMs` unless `force: true`.
	 */
	/** Coalesces concurrent runs: overlapping callers share the in-flight consolidation. */
	async runDream(opts?: {
		readonly days?: number;
		readonly force?: boolean;
		readonly trigger?: "manual" | "scheduled";
		readonly nowMs?: number;
	}): Promise<{ readonly run: DreamRunRecord; readonly status: DreamStatus }> {
		if (this.#runInFlight) return this.#runInFlight;
		const run = Promise.resolve()
			.then(() => this.#runDreamOnce(opts))
			.finally(() => {
				if (this.#runInFlight === run) this.#runInFlight = null;
			});
		this.#runInFlight = run;
		return run;
	}

	async #runDreamOnce(opts?: {
		readonly days?: number;
		readonly force?: boolean;
		readonly trigger?: "manual" | "scheduled";
		readonly nowMs?: number;
	}): Promise<{ readonly run: DreamRunRecord; readonly status: DreamStatus }> {
		const startedAtMs = opts?.nowMs ?? Date.now();
		const daysWindow = Math.max(1, Math.min(30, opts?.days ?? 1));
		const trigger = opts?.trigger ?? "manual";
		if (this.#storageNeedsReview)
			throw new Error("Confirm a managed notes directory in Dream preferences before consolidating");
		this.#confineNotesDir(this.#notesDir);
		const lastDreamMs = Number(this.#getMeta("last_dream_at_ms") ?? "0") || 0;
		const windowFloorMs = Math.max(lastDreamMs, startedAtMs - daysWindow * 86_400_000);

		// Phase 1: Orient — inspect notes hierarchy (`daily/`, `MEMORY.md`).
		const dailyDir = join(this.#notesDir, "daily");
		this.#confineNotesDir(dailyDir);
		mkdirSync(dailyDir, { recursive: true });

		// Phase 2: Signal — gather session activity since the last consolidation.
		const signals = this.#db
			.prepare(
				"SELECT id, session, excerpt, timestamp_ms FROM dream_signals WHERE timestamp_ms > ? ORDER BY timestamp_ms DESC LIMIT ?",
			)
			.all(
				opts?.force ? startedAtMs - daysWindow * 86_400_000 : windowFloorMs,
				MAX_SIGNALS_PER_RUN,
			) as unknown as SignalRow[];
		signals.reverse();

		if (signals.length === 0 && !opts?.force) {
			const curStatus = this.status();
			const skipped = this.#recordRun({
				runId: uuidv7(),
				trigger,
				daysWindow,
				status: "skipped_no_activity",
				signalsProcessed: 0,
				filesIndexed: curStatus.filesIndexed,
				chunksIndexed: curStatus.chunksIndexed,
				journalPath: null,
				startedAtMs,
				finishedAtMs: Date.now(),
				error: null,
			});
			return { run: skipped, status: this.status() };
		}

		// Phase 3: Consolidate — build fallback digest, optionally synthesize with selected model, and append to `notes/daily/YYYY-MM-DD.md`.
		const dayIso = new Date(startedAtMs).toISOString().slice(0, 10);
		const journalRel = `daily/${dayIso}.md`;
		const journalFull = join(this.#notesDir, journalRel);

		const memoryRootPath = join(this.#notesDir, "MEMORY.md");
		for (const target of [journalFull, memoryRootPath]) {
			const stat = pathStat(target);
			if (stat && (!stat.isFile() || stat.size > MAX_INDEX_FILE_BYTES))
				throw new Error("Dream journal target is not a supported file");
		}
		if (trigger === "manual") {
			// Reserve before billing, including attempts that fail. Do not rely on the pruned run history.
			const sameDay = this.#getMeta("manual_attempt_day") === dayIso;
			const attempts = sameDay ? Number(this.#getMeta("manual_attempts") ?? "0") : 0;
			if (attempts >= MAX_MANUAL_RUNS_PER_DAY)
				throw new Error(`Dream manual consolidation cap reached (${MAX_MANUAL_RUNS_PER_DAY}/day)`);
			this.#setMeta("manual_attempt_day", dayIso);
			this.#setMeta("manual_attempts", String(attempts + 1));
		}

		const timeStr = new Date(startedAtMs).toISOString().slice(11, 16);
		const bySession = new Map<string, string[]>();
		for (const sig of signals) {
			const list = bySession.get(sig.session) ?? [];
			list.push(sig.excerpt.replace(/\s+/g, " ").trim());
			bySession.set(sig.session, list);
		}

		const fallbackLines: string[] = [];
		if (bySession.size === 0) {
			fallbackLines.push("- Manual consolidation checkpoint (no new session turn signals in window).");
		} else {
			for (const [sess, items] of bySession) {
				const latest = items.slice(-3);
				fallbackLines.push(
					`### Session \`${sess.slice(0, 8)}\` (${items.length} turn signal${items.length === 1 ? "" : "s"})`,
				);
				for (const item of latest) {
					fallbackLines.push(`- ${item}`);
				}
				fallbackLines.push("");
			}
		}
		const digest = fallbackLines.join("\n").trimEnd();
		const fallbackBody =
			digest.length <= MAX_DIGEST_CHARS
				? digest
				: `${digest.slice(0, digest.lastIndexOf("\n", MAX_DIGEST_CHARS)).trimEnd()}\n\n- Additional excerpts omitted.`;

		let consolidatedBody = fallbackBody;
		let synthesized = false;
		let dreamTokens: number | undefined;
		const synthConfig = this.synthesizer();

		if (synthConfig.enabled && synthConfig.model !== null && signals.length > 0 && this.#hooks.synthesize) {
			const outcome = await this.#hooks.synthesize({
				choice: synthConfig.model,
				prompt: synthConfig.prompt,
				dayIso,
				timeStr,
				signalsCount: signals.length,
				rawDigest: fallbackBody,
			});
			if (outcome.spend) {
				dreamTokens = outcome.spend.total;
				const cumulative = this.recordModelSpend(outcome.spend, startedAtMs);
				if (this.#hooks.onModelCounter) {
					await Promise.resolve(this.#hooks.onModelCounter(cumulative)).catch(() => {});
				}
			}
			if (outcome.synthesizedMarkdown) {
				consolidatedBody = outcome.synthesizedMarkdown;
				synthesized = true;
			}
		}

		const sectionText = `## Consolidation (${timeStr} UTC)\n\n${consolidatedBody}`;
		// Re-read at write time so external edits during synthesis are preserved.
		this.#confineNotesDir(dailyDir);
		const headerIfNew = pathStat(journalFull)
			? `${readNote(journalFull).text.trimEnd()}\n\n`
			: `# Daily Memory — ${dayIso}\n\n`;
		const journal = `${headerIfNew}${sectionText.trimEnd()}\n`;
		if (Buffer.byteLength(journal) > MAX_INDEX_FILE_BYTES)
			throw new Error("Dream journal reached its daily size limit");
		writeFileNoFollow(journalFull, journal, (path) => this.#confineNotesDir(path));

		// Maintain a non-destructive summary at `notes/MEMORY.md`.
		if (!pathStat(memoryRootPath)) {
			writeFileNoFollow(
				memoryRootPath,
				[
					"# Consolidated Workspace Memory",
					"",
					"Authoritative Markdown notes indexed by `rcarmo.dream` with revision-cited line spans.",
					"",
					`- Latest daily journal: \`${journalRel}\``,
					"",
				].join("\n"),
				(path) => this.#confineNotesDir(path),
			);
		}

		// Phase 4: Prune & Index — prune signals older than 30 days, advance `last_dream_at_ms`, and rebuild FTS5 index!
		const pruneBeforeMs = startedAtMs - 30 * 86_400_000;
		this.#db.prepare("DELETE FROM dream_signals WHERE timestamp_ms < ?").run(pruneBeforeMs);
		this.#setMeta("last_dream_at_ms", String(startedAtMs));
		const rebuilt = this.rebuildIndex(startedAtMs);

		const recorded = this.#recordRun({
			runId: uuidv7(),
			trigger,
			daysWindow,
			status: "consolidated",
			signalsProcessed: signals.length,
			filesIndexed: rebuilt.filesIndexed,
			chunksIndexed: rebuilt.chunksIndexed,
			journalPath: journalRel,
			startedAtMs,
			finishedAtMs: Date.now(),
			error: null,
			...(synthesized ? { synthesized: true } : {}),
			...(dreamTokens !== undefined ? { dreamTokens } : {}),
		});

		return { run: recorded, status: this.status() };
	}

	#recordRun(entry: DreamRunRecord): DreamRunRecord {
		this.#db
			.prepare(
				`INSERT INTO dream_runs (
					run_id, trigger_kind, days_window, status, signals_processed,
					files_indexed, chunks_indexed, journal_path, started_at_ms, finished_at_ms, error,
					synthesized, dream_tokens
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				entry.runId,
				entry.trigger,
				entry.daysWindow,
				entry.status,
				entry.signalsProcessed,
				entry.filesIndexed,
				entry.chunksIndexed,
				entry.journalPath,
				entry.startedAtMs,
				entry.finishedAtMs,
				entry.error,
				entry.synthesized ? 1 : 0,
				entry.dreamTokens ?? null,
			);
		this.#db
			.prepare(
				`DELETE FROM dream_runs WHERE run_id NOT IN (
					SELECT run_id FROM dream_runs ORDER BY started_at_ms DESC LIMIT ?
				)`,
			)
			.run(MAX_RUN_RECORDS);
		return entry;
	}

	status(piWorkspace?: WorkspaceId): DreamStatus {
		const lastDreamRaw = this.#getMeta("last_dream_at_ms");
		const lastDreamAtMs = lastDreamRaw ? Number(lastDreamRaw) : null;
		const lastIdxRaw = this.#getMeta("last_indexed_at_ms");
		const lastIndexedAtMs = lastIdxRaw ? Number(lastIdxRaw) : null;
		const filesIndexed = Number(this.#getMeta("files_indexed") ?? "0") || 0;
		const chunksIndexed = Number(this.#getMeta("chunks_indexed") ?? "0") || 0;
		const autoDreamEnabled = this.#getMeta("auto_dream_enabled") !== "false";

		const pendingRow = this.#db
			.prepare("SELECT COUNT(*) AS cnt FROM dream_signals WHERE timestamp_ms > ?")
			.get(lastDreamAtMs ?? 0) as { cnt: number };

		const runRows = this.#db
			.prepare("SELECT * FROM dream_runs ORDER BY started_at_ms DESC LIMIT 15")
			.all() as unknown as RunRow[];

		return {
			...(piWorkspace !== undefined ? { piWorkspace } : {}),
			notesDir: this.#notesDir,
			...(this.#storageNeedsReview ? { storageNeedsReview: true } : {}),
			autoDreamEnabled,
			synthesizer: this.synthesizer(),
			synthesizerUsage: this.synthesizerUsage(),
			filesIndexed: this.#storageNeedsReview ? 0 : filesIndexed,
			chunksIndexed: this.#storageNeedsReview ? 0 : chunksIndexed,
			pendingSignals: Number(pendingRow?.cnt ?? 0),
			lastIndexedAtMs: this.#storageNeedsReview ? null : lastIndexedAtMs,
			lastDreamAtMs,
			recentRuns: runRows.map((r) => ({
				runId: r.run_id,
				trigger: r.trigger_kind === "scheduled" ? "scheduled" : "manual",
				daysWindow: r.days_window,
				status: r.status as DreamRunRecord["status"],
				signalsProcessed: r.signals_processed,
				filesIndexed: r.files_indexed,
				chunksIndexed: r.chunks_indexed,
				journalPath: r.journal_path,
				startedAtMs: r.started_at_ms,
				finishedAtMs: r.finished_at_ms,
				error: r.error,
				...(r.synthesized ? { synthesized: true } : {}),
				...(typeof r.dream_tokens === "number" && r.dream_tokens > 0 ? { dreamTokens: r.dream_tokens } : {}),
			})),
		};
	}
}
