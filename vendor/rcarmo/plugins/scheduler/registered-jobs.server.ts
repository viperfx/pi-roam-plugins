import { mkdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { type TableItem, uuidv7 } from "@earendil-works/pi-roam/v1";
import { defaultSystemTimezone, prepareCronSchedule } from "../../shared/cron/cron.ts";
import type { RegisteredServerJob } from "./contract.server.ts";

const LEASE_MS = 120_000;
const HEARTBEAT_MS = 20_000;

// Reloads may replace this module while its old callbacks are still running. In one
// Pi process, guard those callbacks even when suspend or a clock jump expires SQLite leases.
const RUNNING = Symbol.for("rcarmo.scheduler.registered-job-runs");
const schedulerProcess = process as typeof process & { [RUNNING]?: Map<string, string> };
schedulerProcess[RUNNING] ??= new Map();
const running = schedulerProcess[RUNNING];

type JobEntry = TableItem<RegisteredServerJob>;
type Schedule = { readonly id: string; readonly signature: string; nextAfter(nowMs: number): number | null };
type Prepared = { readonly signature: string; readonly schedule: Pick<Schedule, "nextAfter"> | null };
type Saved = {
	signature: string;
	next_fire_ms: number | null;
	lease_token: string | null;
	lease_until_ms: number | null;
};

/** A separate connection to Scheduler's database so a running registration can drain across a facet reload. */
export class RegisteredJobStore {
	readonly #db: DatabaseSync;
	readonly #scope: string;

	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.#db = new DatabaseSync(path);
		try {
			this.#scope = path === ":memory:" ? uuidv7() : realpathSync(path);
			this.#db.exec(`
				PRAGMA busy_timeout = 5000;
				PRAGMA journal_mode = WAL;
				CREATE TABLE IF NOT EXISTS registered_job_schedules (
					id TEXT PRIMARY KEY,
					signature TEXT NOT NULL,
					next_fire_ms INTEGER,
					lease_token TEXT,
					lease_until_ms INTEGER
				);
			`);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	#schedule(id: string): Saved | undefined {
		return this.#db.prepare("SELECT * FROM registered_job_schedules WHERE id = ?").get(id) as Saved | undefined;
	}

	/** The next saved firing, including null for a schedule that has no match. */
	nextFire(id: string): number | null | undefined {
		return this.#schedule(id)?.next_fire_ms;
	}

	#key(id: string): string {
		return JSON.stringify([this.#scope, id]);
	}

	track(id: string, token: string): () => void {
		const key = this.#key(id);
		running.set(key, token);
		return () => {
			if (running.get(key) === token) running.delete(key);
		};
	}

	advance(schedule: Schedule, nowMs: number, skipDue: boolean): string | undefined {
		const activeToken = running.get(this.#key(schedule.id));
		const future = (row: Saved | undefined) =>
			row?.signature === schedule.signature && (row.next_fire_ms === null || row.next_fire_ms > nowMs);
		const current = this.#schedule(schedule.id);
		if (future(current)) {
			if (activeToken && current?.lease_token === activeToken && (current.lease_until_ms ?? 0) <= nowMs) {
				this.renew(schedule.id, activeToken, nowMs);
			}
			return;
		}

		const next = schedule.nextAfter(nowMs);
		this.#db.exec("BEGIN IMMEDIATE;");
		try {
			const saved = this.#schedule(schedule.id);
			if (future(saved)) {
				this.#db.exec("COMMIT;");
				return;
			}
			const ownsLease = activeToken !== undefined && saved?.lease_token === activeToken;
			const liveLease = saved?.lease_until_ms != null && saved.lease_until_ms > nowMs;
			// A missed fire on first observation (start, reload, or re-registration) is skipped.
			// Advance before offering the invocation so an interruption never replays this firing.
			const token =
				!skipDue && !activeToken && !liveLease && saved?.signature === schedule.signature ? uuidv7() : undefined;
			this.#db
				.prepare(`
				INSERT INTO registered_job_schedules (id, signature, next_fire_ms, lease_token, lease_until_ms)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					signature = excluded.signature,
					next_fire_ms = excluded.next_fire_ms,
					lease_token = excluded.lease_token,
					lease_until_ms = excluded.lease_until_ms
			`)
				.run(
					schedule.id,
					schedule.signature,
					next,
					token ?? (ownsLease || liveLease ? (saved?.lease_token ?? null) : null),
					token || ownsLease
						? Math.max(nowMs + LEASE_MS, saved?.lease_until_ms ?? 0)
						: liveLease
							? (saved?.lease_until_ms ?? null)
							: null,
				);
			this.#db.exec("COMMIT;");
			return token;
		} catch (error) {
			this.#db.exec("ROLLBACK;");
			throw error;
		}
	}

	renew(id: string, token: string, nowMs: number): boolean {
		return (
			this.#db
				.prepare(`UPDATE registered_job_schedules SET lease_until_ms = MAX(lease_until_ms, ?)
			WHERE id = ? AND lease_token = ?`)
				.run(nowMs + LEASE_MS, id, token).changes !== 0
		);
	}

	release(id: string, token: string): void {
		this.#db
			.prepare(`UPDATE registered_job_schedules SET lease_token = NULL, lease_until_ms = NULL
			WHERE id = ? AND lease_token = ?`)
			.run(id, token);
	}

	close(): void {
		this.#db.close();
	}
}

function identity(entry: JobEntry) {
	const cron = entry.value.cron.trim();
	const timezone = entry.value.timezone || defaultSystemTimezone();
	return { cron, timezone, signature: JSON.stringify([entry.plugin, cron, timezone]) };
}

/** Dispatches registered jobs independently from user tasks. No retries for a claimed firing. */
export class RegisteredJobRunner {
	readonly #active = new Map<string, Promise<void>>();
	readonly #seen = new Map<string, string>();
	readonly #prepared = new Map<string, Prepared>();
	#stopping: Promise<void> | undefined;
	readonly #store: RegisteredJobStore;
	readonly #jobs: () => ReadonlyMap<string, JobEntry>;
	readonly #report: (id: string, error: unknown) => void;
	readonly #clock: () => number;

	constructor(
		store: RegisteredJobStore,
		jobs: () => ReadonlyMap<string, JobEntry>,
		report: (id: string, error: unknown) => void,
		clock = Date.now,
	) {
		this.#store = store;
		this.#jobs = jobs;
		this.#report = report;
		this.#clock = clock;
	}

	observe(): void {
		const jobs = this.#jobs();
		for (const [id, prepared] of this.#prepared) {
			const entry = jobs.get(id);
			if (entry && identity(entry).signature === prepared.signature) continue;
			this.#prepared.delete(id);
			this.#seen.delete(id);
		}
	}

	tick(nowMs: number): void {
		if (this.#stopping) return;
		this.observe();
		for (const [id, entry] of this.#jobs()) {
			const { cron, timezone, signature } = identity(entry);
			let prepared = this.#prepared.get(id);
			if (!prepared) {
				try {
					const schedule = prepareCronSchedule(cron, timezone);
					if ("impossible" in schedule) throw schedule.impossible;
					prepared = { signature, schedule };
				} catch (error) {
					prepared = { signature, schedule: null };
					this.#report(id, error);
				}
				this.#prepared.set(id, prepared);
			}
			if (!prepared.schedule) continue;
			try {
				const skip = this.#seen.get(id) !== signature;
				const token = this.#store.advance({ id, signature, nextAfter: prepared.schedule.nextAfter }, nowMs, skip);
				this.#seen.set(id, signature);
				if (token) this.#start(id, signature, token, nowMs);
			} catch (error) {
				this.#report(id, error);
			}
		}
	}

	#start(id: string, signature: string, token: string, nowMs: number): void {
		const untrack = this.#store.track(id, token);
		const heartbeat = setInterval(() => {
			try {
				this.#store.renew(id, token, this.#clock());
			} catch (error) {
				this.#report(id, error);
			}
		}, HEARTBEAT_MS);
		heartbeat.unref?.();
		const run = Promise.resolve()
			.then(async () => {
				const current = this.#jobs().get(id);
				if (this.#stopping || !current || identity(current).signature !== signature) return;
				if (!this.#store.renew(id, token, Math.max(nowMs, this.#clock()))) return;
				await current.value.run(nowMs);
			})
			.catch((error) => this.#report(id, error))
			.finally(() => {
				clearInterval(heartbeat);
				try {
					this.#store.release(id, token);
				} catch (error) {
					this.#report(id, error);
				} finally {
					untrack();
					this.#active.delete(id);
				}
			});
		this.#active.set(id, run);
	}

	/** Stop claiming now, but keep heartbeats and the connection until old work has finished. */
	stop(): Promise<void> {
		this.#stopping ??= Promise.allSettled(this.#active.values()).then(() => this.#store.close());
		return this.#stopping;
	}
}
