// The owner-scoped signal store (one SQLite file under the Pi data dir) and the consolidation driver. The store owns
// the day's captured signals and the last-consolidation marker; the deterministic shaping lives in `src/pipeline.ts`,
// and the optional model call is an injected `synthesize` hook (wired to `synthesizer.ts` by the server, faked in
// tests). Signals never leave the machine until a consolidated note is produced; raw per-turn excerpts are kept local
// and pruned after 30 days, so only the synthesized journal is ever published.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type ConsolidationResult,
	DEFAULT_RECALL,
	DEFAULT_SYNTH,
	type RecallConfig,
	type SynthConfig,
} from "./contract.ts";
import type { PendingNote } from "./src/delivery.ts";
import {
	buildConsolidationSection,
	buildDigest,
	buildNote,
	consolidationDayFor,
	dayOf,
	dayWindow,
	groupByProject,
	noteNameFor,
	type ProjectGroup,
	type Signal,
	sessionCount,
} from "./src/pipeline.ts";

/** Signals kept at most this many rows (newest wins), a hard cap against unbounded growth. */
const MAX_SIGNALS_STORED = 10_000;
/** Signals older than this are pruned after each consolidation; the published journal is the durable record. */
const SIGNAL_RETENTION_MS = 30 * 86_400_000;
/** Captured excerpts are stored at most this long (the worker already slices to ~600). */
const MAX_EXCERPT_CHARS = 1_200;
/** A pending wiki write is retried at most this many times before it is abandoned (and flagged for the owner). */
export const MAX_DELIVERY_ATTEMPTS = 5;

/** The outcome of a model synthesis attempt, as the store consumes it (see `synthesizer.ts`). */
export interface SynthesizeOutcome {
	/** The synthesized Markdown body, or `null` to fall back to the deterministic digest. */
	readonly markdown: string | null;
	/** The model's display name when it produced a body, else `null`. */
	readonly modelName: string | null;
	/** Total tokens spent (0 when nothing ran). */
	readonly tokens: number;
}

/** The injected synthesis hook: turns a day's digest into Markdown, or returns `null` to keep the digest. */
export type SynthesizeHook = (args: {
	readonly config: SynthConfig;
	/** The project-grouped deterministic digest (one `### <Project>` subsection per project) as untrusted raw material. */
	readonly digest: string;
	readonly dayIso: string;
	readonly signalsCount: number;
	/** The project display names present this run, in note order (`Other` last), for the model to reproduce. */
	readonly projects: readonly string[];
}) => Promise<SynthesizeOutcome>;

/**
 * The injected project resolver: maps each distinct session id of the day to its active Roam project display name
 * (its nearest containing coding project, else nearest named workspace), or `null` for a session that resolves to no
 * project (a scratch/root session). Called once per run with the day's distinct session ids; when omitted, every
 * session falls into the `Other` bucket. The resolution touches the live workspace tree, so it lives in the server
 * (injected here to keep the store pure and unit-testable).
 */
export type ResolveProjectsHook = (sessionIds: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;

export interface ConsolidateOptions {
	readonly dayIso: string;
	readonly nowMs: number;
	readonly trigger: "manual" | "scheduled";
	readonly force: boolean;
	readonly config: SynthConfig;
	/** When omitted, consolidation is purely deterministic (digest only). */
	readonly synthesize?: SynthesizeHook;
	/** Resolves each session to its Roam project; when omitted, every session falls into the `Other` bucket. */
	readonly resolveProjects?: ResolveProjectsHook;
	/**
	 * Enqueue the note for a wiki write (a pending record the server then delivers to the target session). When false
	 * or omitted, it is a dry run: the note is produced and returned but nothing is enqueued (`delivery: "dry_run"`).
	 */
	readonly deliver?: boolean;
	/** A new unique id for the pending record (injected so tests are deterministic). Required when `deliver`. */
	readonly newPendingId?: () => string;
	/** The configured target session, if any — used only to decide `delivery` (`no_target` when absent). */
	readonly targetSession?: string | null;
}

interface SignalRow {
	readonly session: string;
	readonly excerpt: string;
	readonly timestamp_ms: number;
}

interface PendingRow {
	readonly pending_id: string;
	readonly day: string;
	readonly note_name: string;
	readonly full_note: string;
	readonly section: string;
	readonly attempts: number;
}

export class SignalStore {
	readonly #db: DatabaseSync;

	constructor(dbPath: string) {
		// SQLite cannot create intermediate directories; ensure the data folder exists before opening.
		mkdirSync(dirname(dbPath), { recursive: true });
		this.#db = new DatabaseSync(dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL");
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS dreamwiki_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS dreamwiki_signals (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				session TEXT NOT NULL,
				excerpt TEXT NOT NULL,
				timestamp_ms INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_dreamwiki_signals_ts ON dreamwiki_signals (timestamp_ms ASC);
			CREATE TABLE IF NOT EXISTS dreamwiki_pending (
				pending_id TEXT PRIMARY KEY,
				day TEXT NOT NULL,
				note_name TEXT NOT NULL,
				full_note TEXT NOT NULL,
				section TEXT NOT NULL,
				status TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				created_at_ms INTEGER NOT NULL,
				last_attempt_ms INTEGER,
				confirmed_at_ms INTEGER,
				detail TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_dreamwiki_pending_status ON dreamwiki_pending (status);
		`);
	}

	close(): void {
		this.#db.close();
	}

	#getMeta(key: string): string | undefined {
		const row = this.#db.prepare("SELECT value FROM dreamwiki_meta WHERE key = ?").get(key) as
			| { value: string }
			| undefined;
		return row?.value;
	}

	#setMeta(key: string, value: string): void {
		this.#db
			.prepare("INSERT INTO dreamwiki_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?")
			.run(key, value, value);
	}

	/** Records one captured turn signal, stamped on the server clock, trimming to the stored cap and enforcing it. */
	recordSignal(session: string, excerpt: string, timestampMs: number): void {
		const trimmed = excerpt.trim().slice(0, MAX_EXCERPT_CHARS);
		if (trimmed === "") return;
		this.#db
			.prepare("INSERT INTO dreamwiki_signals (session, excerpt, timestamp_ms) VALUES (?, ?, ?)")
			.run(session, trimmed, timestampMs);
		this.#db
			.prepare(
				"DELETE FROM dreamwiki_signals WHERE id <= (SELECT id FROM dreamwiki_signals ORDER BY id DESC LIMIT 1 OFFSET ?)",
			)
			.run(MAX_SIGNALS_STORED);
	}

	/** The signals captured during America/Toronto day `dayIso`, oldest first. */
	signalsForDay(dayIso: string): Signal[] {
		const { startMs, endMs } = dayWindow(dayIso);
		const rows = this.#db
			.prepare(
				"SELECT session, excerpt, timestamp_ms FROM dreamwiki_signals WHERE timestamp_ms >= ? AND timestamp_ms < ? ORDER BY timestamp_ms ASC",
			)
			.all(startMs, endMs) as unknown as SignalRow[];
		return rows.map((r) => ({ session: r.session, excerpt: r.excerpt, timestampMs: r.timestamp_ms }));
	}

	/** Pending signals: those captured since the last consolidation (all of them if none has run). */
	pendingSignals(): number {
		const since = Number(this.#getMeta("last_consolidation_at_ms") ?? "0") || 0;
		const row = this.#db
			.prepare("SELECT COUNT(*) AS cnt FROM dreamwiki_signals WHERE timestamp_ms > ?")
			.get(since) as { cnt: number };
		return row.cnt;
	}

	lastConsolidationAtMs(): number | null {
		const raw = this.#getMeta("last_consolidation_at_ms");
		return raw ? Number(raw) || null : null;
	}

	/** The synthesis config, synced from the owner preference by the service; the deterministic default until set. */
	synthConfig(): SynthConfig {
		const raw = this.#getMeta("synth_json");
		if (!raw) return DEFAULT_SYNTH;
		try {
			return { ...DEFAULT_SYNTH, ...(JSON.parse(raw) as Partial<SynthConfig>) };
		} catch {
			return DEFAULT_SYNTH;
		}
	}

	setSynthConfig(config: SynthConfig): void {
		this.#setMeta("synth_json", JSON.stringify(config));
	}

	/** The configured wiki-write target session, synced from the owner preference; `null` until set. */
	targetSession(): string | null {
		return this.#getMeta("target_session") ?? null;
	}

	setTargetSession(session: string | null): void {
		if (session) this.#setMeta("target_session", session);
		else this.#db.prepare("DELETE FROM dreamwiki_meta WHERE key = ?").run("target_session");
	}

	/** The recall (read-half) config, synced from the owner preference; the off-by-default `DEFAULT_RECALL` until set. */
	recallConfig(): RecallConfig {
		const raw = this.#getMeta("recall_json");
		if (!raw) return DEFAULT_RECALL;
		try {
			return { ...DEFAULT_RECALL, ...(JSON.parse(raw) as Partial<RecallConfig>) };
		} catch {
			return DEFAULT_RECALL;
		}
	}

	setRecallConfig(config: RecallConfig): void {
		this.#setMeta("recall_json", JSON.stringify(config));
	}

	/** Enqueues a pending wiki write (status `pending`, 0 attempts). */
	#enqueuePending(args: {
		readonly pendingId: string;
		readonly day: string;
		readonly noteName: string;
		readonly fullNote: string;
		readonly section: string;
		readonly nowMs: number;
	}): void {
		this.#db
			.prepare(
				"INSERT INTO dreamwiki_pending (pending_id, day, note_name, full_note, section, status, attempts, created_at_ms) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)",
			)
			.run(args.pendingId, args.day, args.noteName, args.fullNote, args.section, args.nowMs);
	}

	/** The pending wiki writes still awaiting confirmation and under the retry cap, oldest first (retried each run). */
	pendingUnwritten(): PendingNote[] {
		const rows = this.#db
			.prepare(
				"SELECT pending_id, day, note_name, full_note, section, attempts FROM dreamwiki_pending WHERE status = 'pending' AND attempts < ? ORDER BY created_at_ms ASC",
			)
			.all(MAX_DELIVERY_ATTEMPTS) as unknown as PendingRow[];
		return rows.map((r) => ({
			pendingId: r.pending_id,
			day: r.day,
			noteName: r.note_name,
			fullNote: r.full_note,
			section: r.section,
			attempts: r.attempts,
		}));
	}

	/** Count of pending writes still awaiting confirmation (including any over the retry cap). */
	pendingWritesCount(): number {
		const row = this.#db.prepare("SELECT COUNT(*) AS cnt FROM dreamwiki_pending WHERE status = 'pending'").get() as {
			cnt: number;
		};
		return row.cnt;
	}

	/** Records a delivery attempt (bumps the counter and timestamp); leaves the record pending. */
	noteAttempt(pendingId: string, nowMs: number): void {
		this.#db
			.prepare("UPDATE dreamwiki_pending SET attempts = attempts + 1, last_attempt_ms = ? WHERE pending_id = ?")
			.run(nowMs, pendingId);
	}

	/** Marks a pending write confirmed (`ok`) or records the failure detail. Returns whether a row was updated. */
	resolvePending(pendingId: string, ok: boolean, nowMs: number, detail?: string): boolean {
		const res = ok
			? this.#db
					.prepare(
						"UPDATE dreamwiki_pending SET status = 'written', confirmed_at_ms = ? WHERE pending_id = ? AND status = 'pending'",
					)
					.run(nowMs, pendingId)
			: this.#db
					.prepare("UPDATE dreamwiki_pending SET detail = ? WHERE pending_id = ? AND status = 'pending'")
					.run(detail ?? null, pendingId);
		return res.changes > 0;
	}

	/**
	 * Runs one consolidation over America/Toronto day `dayIso`: group -> digest -> optional synthesis -> build the note.
	 * Deterministic end to end except for the optional model body. Advances the last-consolidation marker and prunes
	 * signals older than the retention window. When `deliver` is set and a target session is configured, it enqueues a
	 * pending wiki write (the server delivers it to the target session's agent); otherwise it is a dry run.
	 */
	async consolidate(opts: ConsolidateOptions): Promise<ConsolidationResult> {
		const signals = this.signalsForDay(opts.dayIso);
		// Resolve each distinct session to its Roam project once per run (not per signal), then group by project.
		const distinctSessions = [...new Set(signals.map((s) => s.session))];
		const projectOf = opts.resolveProjects
			? await opts.resolveProjects(distinctSessions)
			: new Map<string, string | null>();
		const groups: ProjectGroup[] = groupByProject(signals, projectOf);
		const digest = buildDigest(groups);

		let body = digest;
		let modelName: string | null = null;
		let synthesized = false;
		let tokens = 0;

		if (opts.config.enabled && opts.config.model !== null && signals.length > 0 && opts.synthesize) {
			const outcome = await opts.synthesize({
				config: opts.config,
				digest,
				dayIso: opts.dayIso,
				signalsCount: signals.length,
				projects: groups.map((g) => g.project),
			});
			tokens = outcome.tokens;
			if (outcome.markdown) {
				body = outcome.markdown;
				modelName = outcome.modelName;
				synthesized = true;
			}
		}

		const noteInput = {
			dayIso: opts.dayIso,
			projectGroups: groups,
			body,
			generatedAtMs: opts.nowMs,
			signalsCount: signals.length,
			modelName,
		};
		const markdown = buildNote(noteInput);

		this.#setMeta("last_consolidation_at_ms", String(opts.nowMs));
		this.#db.prepare("DELETE FROM dreamwiki_signals WHERE timestamp_ms < ?").run(opts.nowMs - SIGNAL_RETENTION_MS);

		// Decide the hand-off: enqueue a pending wiki write unless this is a dry run or there is no target session.
		let delivery: ConsolidationResult["delivery"] = "dry_run";
		let pendingId: string | null = null;
		let reason: string | null = null;
		if (opts.deliver) {
			if (!opts.targetSession) {
				delivery = "no_target";
				reason = "No target session configured (set the Dream Wiki target session in Preferences).";
			} else if (signals.length === 0 && !opts.force) {
				delivery = "dry_run";
				reason = "No activity for this day; nothing enqueued.";
			} else {
				pendingId = (opts.newPendingId ?? (() => `pending-${opts.nowMs}`))();
				this.#enqueuePending({
					pendingId,
					day: opts.dayIso,
					noteName: noteNameFor(opts.dayIso),
					fullNote: markdown,
					section: buildConsolidationSection(noteInput),
					nowMs: opts.nowMs,
				});
				delivery = "delivered";
			}
		}

		return {
			day: opts.dayIso,
			noteName: noteNameFor(opts.dayIso),
			markdown,
			signalsProcessed: signals.length,
			sessionsCovered: sessionCount(groups),
			synthesized,
			model: modelName,
			tokens,
			trigger: opts.trigger,
			delivery,
			pendingId,
			reason,
			wrote: false,
		};
	}
}

export { consolidationDayFor, dayOf };
