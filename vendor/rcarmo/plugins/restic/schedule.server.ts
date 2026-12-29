import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PersonId, ThingId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { prepareCronSchedule } from "../../shared/cron/cron.ts";
import type { ScheduleAudit, ScheduleStatus } from "./contract.ts";

// One claim can start per tick; a second concurrent scheduled backup is never queued.
const BATCH = 16;
const LATE_MS = 60_000;

export type Schedule = {
	thing: ThingId;
	workspace: WorkspaceId;
	person: PersonId;
	configRevision: number;
	cron: string;
	timezone: string;
	revision: string;
	nextAt: number | null;
};
export type Claim = { thing: ThingId; workspace: WorkspaceId; token: string };
type Outcome = "missed" | "interrupted" | "busy" | "blocked" | "succeeded" | "failed";

export function nextSchedule(cron: string, timezone: string, now: number): number {
	if (/^[+-]/.test(timezone)) throw new Error("Use an IANA timezone name, not a UTC offset.");
	const schedule = prepareCronSchedule(cron, timezone);
	if ("impossible" in schedule) throw schedule.impossible;
	const next = schedule.nextAfter(now);
	if (next === null) throw new Error("This schedule has no future firing.");
	return next;
}

/** A separate per-Thing store. It contains no repository paths, credential tokens or subprocess output. */
export class ScheduleStore {
	readonly #db: DatabaseSync;
	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		this.#db = new DatabaseSync(path);
		try {
			this.#db.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA busy_timeout = 1000;
				PRAGMA foreign_keys = ON;
				CREATE TABLE IF NOT EXISTS schedule (
					thing TEXT PRIMARY KEY, workspace TEXT NOT NULL, person TEXT NOT NULL,
					configRevision INTEGER NOT NULL, cron TEXT NOT NULL, timezone TEXT NOT NULL,
					revision TEXT NOT NULL, nextAt INTEGER, token TEXT UNIQUE, begun INTEGER NOT NULL DEFAULT 0, claimedAt INTEGER
				);
				CREATE INDEX IF NOT EXISTS schedule_due ON schedule(nextAt, thing) WHERE nextAt IS NOT NULL;
				CREATE TABLE IF NOT EXISTS schedule_events (
					id INTEGER PRIMARY KEY, thing TEXT NOT NULL REFERENCES schedule(thing) ON DELETE CASCADE,
					at INTEGER NOT NULL, outcome TEXT NOT NULL, authorizer TEXT
				);
				CREATE INDEX IF NOT EXISTS schedule_history ON schedule_events(thing, id DESC);
			`);
			// Earlier scheduled history didn't record who authorized a firing. Leave those IDs unknown.
			this.#transaction(() => {
				const fields = this.#db.prepare("PRAGMA table_info(schedule_events)").all();
				if (!fields.some((column) => column.name === "authorizer")) {
					this.#db.exec("ALTER TABLE schedule_events ADD COLUMN authorizer TEXT");
				}
			});
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}

	#transaction<T>(run: () => T): T {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			const result = run();
			this.#db.exec("COMMIT");
			return result;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	#event(thing: ThingId, at: number, outcome: Outcome): void {
		// Snapshot the authorizer under the same transaction as the outcome, never at display time.
		this.#db
			.prepare(`INSERT INTO schedule_events (thing, at, outcome, authorizer)
			SELECT thing, ?, ?, person FROM schedule WHERE thing=?`)
			.run(at, outcome, thing);
		this.#db
			.prepare(`DELETE FROM schedule_events WHERE thing = ? AND id IN
			(SELECT id FROM schedule_events WHERE thing = ? ORDER BY id DESC LIMIT -1 OFFSET 20)`)
			.run(thing, thing);
	}

	status(thing: ThingId): ScheduleStatus | null {
		const row = this.#db
			.prepare("SELECT cron, timezone, revision, nextAt, configRevision, token FROM schedule WHERE thing = ?")
			.get(thing) as
			| (Pick<Schedule, "cron" | "timezone" | "revision" | "nextAt" | "configRevision"> & { token: string | null })
			| undefined;
		if (!row) return null;
		const { token, ...summary } = row;
		const last = this.#db
			.prepare("SELECT at, outcome FROM schedule_events WHERE thing = ? ORDER BY id DESC LIMIT 1")
			.get(thing) as { at: number; outcome: Outcome } | undefined;
		return { ...summary, running: token !== null, last: last ?? null };
	}

	audit(thing: ThingId): ScheduleAudit {
		const rows = this.#db
			.prepare("SELECT at, outcome, authorizer FROM schedule_events WHERE thing=? ORDER BY id DESC LIMIT 20")
			.all(thing) as unknown as ScheduleAudit;
		return rows.map((row) => ({ ...row }));
	}

	save(input: Omit<Schedule, "revision" | "nextAt">, expected: string | null, now: number): string {
		const next = nextSchedule(input.cron, input.timezone, now);
		const revision = randomUUID();
		this.#transaction(() => {
			const current = this.status(input.thing);
			if (current?.running)
				throw new Error("The scheduled backup is still finishing. Try again after it has settled.");
			if ((current?.revision ?? null) !== expected)
				throw new Error("The backup schedule changed. Reload Settings and review again.");
			this.#db
				.prepare(`INSERT INTO schedule (thing, workspace, person, configRevision, cron, timezone, revision, nextAt)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thing) DO UPDATE SET workspace=excluded.workspace,
				person=excluded.person, configRevision=excluded.configRevision, cron=excluded.cron, timezone=excluded.timezone,
				revision=excluded.revision, nextAt=excluded.nextAt, token=NULL, begun=0`)
				.run(
					input.thing,
					input.workspace,
					input.person,
					input.configRevision,
					input.cron,
					input.timezone,
					revision,
					next,
				);
		});
		return revision;
	}

	pause(thing: ThingId, expected: string): string {
		const revision = randomUUID();
		if (
			!this.#db
				.prepare("UPDATE schedule SET nextAt=NULL, revision=? WHERE thing=? AND revision=?")
				.run(revision, thing, expected).changes
		) {
			throw new Error("The backup schedule changed. Reload Settings and review again.");
		}
		return revision;
	}

	remove(thing: ThingId): void {
		this.#db.prepare("DELETE FROM schedule WHERE thing=?").run(thing);
	}

	/** The server dispatch passes an opaque claim only. Authorizer and workspace always come from storage. */
	claimed(thing: ThingId, workspace: WorkspaceId, token: string): Schedule | undefined {
		return this.#db
			.prepare("SELECT * FROM schedule WHERE thing=? AND workspace=? AND token=? AND nextAt IS NOT NULL")
			.get(thing, workspace, token) as Schedule | undefined;
	}

	begin(thing: ThingId, workspace: WorkspaceId, token: string): boolean {
		return (
			this.#db
				.prepare(`UPDATE schedule SET begun=1
			WHERE thing=? AND workspace=? AND token=? AND nextAt IS NOT NULL AND begun=0`)
				.run(thing, workspace, token).changes !== 0
		);
	}

	/** Reap in bounded batches. The caller must exclusively own the loop, including drain on reload. */
	interrupt(now: number): ThingId[] {
		return this.#transaction(() => {
			const rows = this.#db.prepare("SELECT thing FROM schedule WHERE token IS NOT NULL LIMIT ?").all(BATCH) as {
				thing: ThingId;
			}[];
			for (const { thing } of rows) {
				this.#db.prepare("UPDATE schedule SET token=NULL, begun=0 WHERE thing=?").run(thing);
				this.#event(thing, now, "interrupted");
			}
			return rows.map(({ thing }) => thing);
		});
	}

	tick(now: number, startedAt: number, busy: boolean): { touched: ThingId[]; claim?: Claim } {
		return this.#transaction(() => {
			const rows = this.#db
				.prepare(
					"SELECT * FROM schedule WHERE nextAt IS NOT NULL AND nextAt<=? ORDER BY nextAt, claimedAt, thing LIMIT ?",
				)
				.all(now, BATCH) as unknown as (Schedule & { nextAt: number; token: string | null })[];
			let claim: Claim | undefined;
			for (const row of rows) {
				let next: number;
				try {
					next = nextSchedule(row.cron, row.timezone, now);
				} catch {
					this.#db.prepare("UPDATE schedule SET nextAt=NULL WHERE thing=?").run(row.thing);
					this.#event(row.thing, row.nextAt, "blocked");
					continue;
				}
				const missed = row.nextAt <= startedAt || now - row.nextAt >= LATE_MS;
				const blocked = busy || claim !== undefined || row.token !== null;
				const token = missed || blocked ? row.token : randomUUID();
				// With equal due times, favour the repository that has waited longest for a slot.
				this.#db
					.prepare("UPDATE schedule SET nextAt=?, token=?, claimedAt=coalesce(?, claimedAt) WHERE thing=?")
					.run(next, token, missed || blocked ? null : now, row.thing);
				if (missed || blocked) this.#event(row.thing, row.nextAt, missed ? "missed" : "busy");
				else if (token) claim = { thing: row.thing, workspace: row.workspace, token };
			}
			return { touched: rows.map(({ thing }) => thing), ...(claim ? { claim } : {}) };
		});
	}

	finish(claim: Claim, now: number, outcome: Exclude<Outcome, "missed">): void {
		this.#transaction(() => {
			const next = outcome === "blocked" ? "nextAt=NULL," : "";
			if (
				this.#db
					.prepare(`UPDATE schedule SET ${next} token=NULL, begun=0 WHERE thing=? AND token=?`)
					.run(claim.thing, claim.token).changes
			) {
				this.#event(claim.thing, now, outcome);
			}
		});
	}

	close(): void {
		this.#db.close();
	}
}
