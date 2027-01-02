import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	forbidden,
	type JsonValue,
	type PersonId,
	type RequestId,
	type RequestOutcome,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { EMPTY_REPLY, type Reply } from "../decision-form/decisions.ts";
import { initialMask, MAX_REPLY_BYTES, project, skipText, visibleDraft } from "./matter.ts";
import type { Delivery, NativeInput, Send, SendResult, Snapshot } from "./protocol.ts";

export const denied = () => forbidden("This decision is not available to answer here.");
export const RESERVATION_MS = 30_000;
export const CHECK_MS = 15_000;
const OUTBOX_MS = 86_400_000;

type NativeOrigin = { session: SessionId; conversation: string; toolCall: string };
export type Binding = NativeOrigin & {
	request: RequestId;
	correlation: string;
	fingerprint: string;
	expires: number;
};
export type Bound = Binding & { revision: number; left: number };
type Person = Pick<Delivery, "person" | "name">;
type Guard = { revision: number; draftRevision: number };
export type Intent = Person & { receipt: string; kind: "send" | "skip"; text: string; at: number };
type Prepared = SendResult | { kind: "reserve"; intent: Intent };

function canonical(value: JsonValue): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	return `{${Object.keys(value)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
		.join(",")}}`;
}
const digest = (value: JsonValue) => createHash("sha256").update(canonical(value)).digest("hex");
export const inputFingerprint = (input: NativeInput) => digest(input);
export function bindingFor(request: RequestId, input: NativeInput, origin: NativeOrigin, expires: number): Binding {
	return { ...origin, request, correlation: input.correlation, fingerprint: inputFingerprint(input), expires };
}
export function sameBinding(left: Binding, right: Binding) {
	return (
		left.request === right.request &&
		left.session === right.session &&
		left.conversation === right.conversation &&
		left.fingerprint === right.fingerprint &&
		left.correlation === right.correlation &&
		left.toolCall === right.toolCall &&
		left.expires === right.expires
	);
}

// Only the checked native result, with this receipt and authenticated person, may turn an intent into a reply.
export function attested(request: RequestId, intent: Intent, outcome: RequestOutcome | null): boolean {
	if (!outcome || outcome.request !== request || outcome.at < intent.at) return false;
	if (intent.kind === "skip")
		return outcome.kind === "declined" && outcome.by === intent.person && outcome.why === intent.receipt;
	const exact = (value: JsonValue) =>
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).length === 1 &&
		value.receipt === intent.receipt;
	return (
		outcome.kind === "resolved" &&
		exact(outcome.result) &&
		outcome.answers.length === 1 &&
		outcome.answers[0]?.person === intent.person &&
		exact(outcome.answers[0].answer)
	);
}

/** Server-only SQLite. All policy checks and CAS changes inside a write are synchronous. Nothing calls Pi mid-transaction. */
export class DecisionStore {
	readonly #db: DatabaseSync;
	readonly #changed = new Map<RequestId, Set<(person?: PersonId) => void>>();
	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		this.#db = new DatabaseSync(path);
		try {
			if (path !== ":memory:") chmodSync(path, 0o600);
			this.#db.exec(`
				PRAGMA foreign_keys=ON;
				PRAGMA journal_mode=DELETE;
				PRAGMA synchronous=FULL;
				PRAGMA secure_delete=ON;
				PRAGMA temp_store=MEMORY;
				CREATE TABLE IF NOT EXISTS asks (
					request TEXT PRIMARY KEY, session TEXT NOT NULL, conversation TEXT NOT NULL,
					toolCall TEXT NOT NULL, correlation TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
					expires INTEGER NOT NULL, revision INTEGER NOT NULL, left INTEGER NOT NULL, due INTEGER NOT NULL
				);
				CREATE INDEX IF NOT EXISTS asks_due ON asks(due,request);
				CREATE TABLE IF NOT EXISTS drafts (
					request TEXT NOT NULL REFERENCES asks(request) ON DELETE CASCADE,
					person TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(request,person)
				);
				CREATE TABLE IF NOT EXISTS intents (
					request TEXT PRIMARY KEY REFERENCES asks(request) ON DELETE CASCADE,
					person TEXT NOT NULL, name TEXT NOT NULL, receipt TEXT NOT NULL UNIQUE,
					kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL
				);
				CREATE TABLE IF NOT EXISTS outbox (
					request TEXT NOT NULL REFERENCES asks(request) ON DELETE CASCADE,
					sequence INTEGER NOT NULL, person TEXT NOT NULL, name TEXT NOT NULL,
					text TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(request,sequence)
				);
				CREATE INDEX IF NOT EXISTS drafts_person ON drafts(person);
				CREATE INDEX IF NOT EXISTS intents_person ON intents(person);
				CREATE INDEX IF NOT EXISTS outbox_person ON outbox(person);
			`);
		} catch (error) {
			this.#db.close();
			throw error;
		}
	}
	close() {
		this.#changed.clear();
		this.#db.close();
	}
	#tx<T>(work: () => T, fence?: () => void): T {
		this.#db.exec("BEGIN IMMEDIATE");
		try {
			fence?.();
			const answer = work();
			fence?.();
			this.#db.exec("COMMIT");
			return answer;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}
	on(request: RequestId, changed: (person?: PersonId) => void) {
		const listeners = this.#changed.get(request) ?? new Set();
		this.#changed.set(request, listeners);
		listeners.add(changed);
		return () => {
			listeners.delete(changed);
			if (!listeners.size) this.#changed.delete(request);
		};
	}
	#publish(request: RequestId, person?: PersonId) {
		for (const changed of this.#changed.get(request) ?? []) changed(person);
	}
	get(request: RequestId): Bound | undefined {
		return this.#db
			.prepare(
				"SELECT request,session,conversation,toolCall,correlation,fingerprint,expires,revision,left FROM asks WHERE request=?",
			)
			.get(request) as Bound | undefined;
	}
	bind(binding: Binding, input: NativeInput, fence?: () => void): Bound {
		return this.#tx(() => {
			const current = this.get(binding.request);
			if (current && !sameBinding(current, binding)) throw denied();
			if (current) return current;
			const sameInput = this.#db.prepare("SELECT request FROM asks WHERE correlation=?").get(binding.correlation);
			if (sameInput) throw denied();
			const left = initialMask(input);
			this.#db
				.prepare("INSERT INTO asks VALUES (?,?,?,?,?,?,?,?,?,?)")
				.run(
					binding.request,
					binding.session,
					binding.conversation,
					binding.toolCall,
					binding.correlation,
					binding.fingerprint,
					binding.expires,
					0,
					left,
					Math.min(binding.expires, Date.now() + CHECK_MS),
				);
			return { ...binding, revision: 0, left };
		}, fence);
	}
	versions(request: RequestId, person: PersonId) {
		const ask = this.get(request);
		if (!ask || !ask.left || ask.expires <= Date.now()) return null;
		const revision = this.#db
			.prepare("SELECT revision FROM drafts WHERE request=? AND person=?")
			.get(request, person)?.revision;
		return { revision: ask.revision, draftRevision: Number(revision ?? 0), busy: this.intent(request) !== undefined };
	}
	#current(binding: Binding): Bound {
		const ask = this.get(binding.request);
		if (!ask || !sameBinding(ask, binding) || !ask.left || ask.expires <= Date.now()) throw denied();
		return ask;
	}
	#draft(request: RequestId, person: PersonId): { revision: number; draft: Reply } {
		const row = this.#db
			.prepare("SELECT revision,body FROM drafts WHERE request=? AND person=?")
			.get(request, person);
		return row === undefined
			? { revision: 0, draft: EMPTY_REPLY }
			: { revision: Number(row.revision), draft: JSON.parse(String(row.body)) };
	}
	#snapshot(ask: Bound, input: NativeInput, person: PersonId): Snapshot {
		const { revision, draft } = this.#draft(ask.request, person);
		return {
			revision: ask.revision,
			draftRevision: revision,
			left: ask.left,
			busy: this.intent(ask.request) !== undefined,
			draft: visibleDraft(input, draft, ask.left, true) as Snapshot["draft"],
		};
	}
	snapshot(binding: Binding, input: NativeInput, person: PersonId, fence: () => void): Snapshot {
		fence();
		return this.#snapshot(this.#current(binding), input, person);
	}
	#save(request: RequestId, person: PersonId, revision: number, draft: Reply) {
		const body = JSON.stringify(draft);
		if (Buffer.byteLength(body) > MAX_REPLY_BYTES || !Number.isSafeInteger(revision)) throw denied();
		this.#db
			.prepare(`INSERT INTO drafts VALUES (?,?,?,?) ON CONFLICT(request,person)
			DO UPDATE SET revision=excluded.revision, body=excluded.body`)
			.run(request, person, revision, body);
	}
	save(
		binding: Binding,
		input: NativeInput,
		person: PersonId,
		guard: Guard & { draft: Reply; full: boolean },
		fence: () => void,
	) {
		const result = this.#tx(() => {
			const ask = this.#current(binding);
			const snapshot = this.#snapshot(ask, input, person);
			if (snapshot.revision !== guard.revision || snapshot.draftRevision !== guard.draftRevision || snapshot.busy)
				return { kind: "conflict", snapshot } as const;
			const visible = visibleDraft(input, guard.draft, ask.left, guard.full);
			// Compact editing neither reads nor overwrites the full form's general note.
			const draft = { ...visible, all: guard.full ? visible.all : snapshot.draft.all };
			this.#save(ask.request, person, snapshot.draftRevision + 1, draft);
			return { kind: "saved", snapshot: this.#snapshot(ask, input, person) } as const;
		}, fence);
		if (result.kind === "saved") this.#publish(binding.request, person);
		return result;
	}
	prepare(binding: Binding, input: NativeInput, sender: Person, args: Send, fence: () => void): Prepared {
		const result = this.#tx<Prepared>(() => {
			const ask = this.#current(binding);
			const snapshot = this.#snapshot(ask, input, sender.person);
			if (snapshot.revision !== args.revision || snapshot.draftRevision !== args.draftRevision || snapshot.busy)
				return { kind: "conflict", snapshot };
			if (args.kind === "send" && Buffer.byteLength(JSON.stringify(args.reply)) > MAX_REPLY_BYTES) throw denied();
			const { remaining, text } =
				args.kind === "skip"
					? { remaining: 0, text: skipText(input, ask.left) }
					: project(input, args.reply, ask.left, args.full);
			const at = Date.now();
			if (!remaining) {
				const intent = { ...sender, receipt: randomUUID(), kind: args.kind, text, at };
				this.#db
					.prepare("INSERT INTO intents VALUES (?,?,?,?,?,?,?)")
					.run(ask.request, intent.person, intent.name, intent.receipt, intent.kind, intent.text, intent.at);
				this.sooner(ask.request, at);
				return { kind: "reserve", intent };
			}
			this.#put(ask, sender, text, at);
			this.#db
				.prepare("UPDATE asks SET revision=revision+1,left=?,due=? WHERE request=?")
				.run(remaining, at, ask.request);
			// Keep the sender's untouched rows. The visible note, if sent, must not be sent twice.
			const draft = visibleDraft(
				input,
				{ each: snapshot.draft.each, all: args.kind === "send" && args.full ? "" : snapshot.draft.all },
				remaining,
				true,
			);
			this.#save(ask.request, sender.person, snapshot.draftRevision + 1, draft);
			return {
				kind: "sent",
				snapshot: this.#snapshot({ ...ask, left: remaining, revision: ask.revision + 1 }, input, sender.person),
			};
		}, fence);
		if (result.kind !== "conflict") this.#publish(binding.request);
		return result;
	}
	#put(ask: Bound, sender: Person, text: string, at: number) {
		const sequence = ask.revision + 1;
		const message = `Decision request ${ask.request} · reply ${sequence}\n${text}`;
		this.#db
			.prepare("INSERT INTO outbox VALUES (?,?,?,?,?,?)")
			.run(ask.request, sequence, sender.person, sender.name, message, at);
	}
	intent(request: RequestId): Intent | undefined {
		return this.#db.prepare("SELECT person,name,receipt,kind,text,at FROM intents WHERE request=?").get(request) as
			| Intent
			| undefined;
	}
	unreserve(request: RequestId, receipt: string) {
		if (this.#db.prepare("DELETE FROM intents WHERE request=? AND receipt=?").run(request, receipt).changes)
			this.#publish(request);
	}
	/** The native close is authoritative. Drop private text even when the close wasn't initiated by this plugin. */
	settle(request: RequestId, outcome: RequestOutcome): boolean {
		const accepted = this.#tx(() => {
			const ask = this.get(request);
			if (!ask || !ask.left || outcome.request !== request) return false;
			const intent = this.intent(request);
			const matched = intent !== undefined && attested(request, intent, outcome);
			// The stores have no common commit clock. Fail closed for an undelivered partial that could have raced the close.
			this.#db.prepare("DELETE FROM outbox WHERE request=? AND at>=?").run(request, outcome.at);
			if (matched) this.#put(ask, intent, intent.text, outcome.at);
			this.#db.prepare("DELETE FROM intents WHERE request=?").run(request);
			this.#db.prepare("DELETE FROM drafts WHERE request=?").run(request);
			this.#db.prepare("UPDATE asks SET left=0,revision=revision+1,due=? WHERE request=?").run(Date.now(), request);
			return matched;
		});
		this.#publish(request);
		return accepted;
	}
	draftPeople(request: RequestId, after: PersonId | "" = ""): PersonId[] {
		return (
			this.#db
				.prepare("SELECT person FROM drafts WHERE request=? AND person>? ORDER BY person LIMIT 16")
				.all(request, after) as { person: PersonId }[]
		).map(({ person }) => person);
	}
	eraseDrafts(request: RequestId) {
		if (this.#db.prepare("DELETE FROM drafts WHERE request=?").run(request).changes) this.#publish(request);
	}
	/** Keep a tombstone until native close so a lost origin cannot recreate an open form on the next read. */
	loseOrigin(request: RequestId) {
		this.#tx(() => {
			this.#db.prepare("DELETE FROM outbox WHERE request=?").run(request);
			this.#db.prepare("DELETE FROM drafts WHERE request=?").run(request);
			this.#db.prepare("DELETE FROM intents WHERE request=?").run(request);
			this.#db.prepare("UPDATE asks SET left=0 WHERE request=?").run(request);
		});
		this.#publish(request);
	}
	remove(request: RequestId) {
		this.#db.prepare("DELETE FROM asks WHERE request=?").run(request);
		this.#publish(request);
	}
	removePerson(person: PersonId) {
		const intents = this.#tx(() => {
			this.#db.prepare("DELETE FROM drafts WHERE person=?").run(person);
			this.#db.prepare("DELETE FROM outbox WHERE person=?").run(person);
			return this.#db.prepare("DELETE FROM intents WHERE person=? RETURNING request").all(person) as {
				request: RequestId;
			}[];
		});
		for (const { request } of intents) this.#publish(request);
	}
	soonest(): number | undefined {
		return this.#db.prepare("SELECT due FROM asks ORDER BY due,request LIMIT 1").get()?.due as number | undefined;
	}
	due(at: number): RequestId[] {
		return (
			this.#db.prepare("SELECT request FROM asks WHERE due<=? ORDER BY due,request LIMIT 8").all(at) as {
				request: RequestId;
			}[]
		).map(({ request }) => request);
	}
	defer(request: RequestId, at: number) {
		this.#db.prepare("UPDATE asks SET due=? WHERE request=?").run(at, request);
	}
	sooner(request: RequestId, at: number) {
		this.#db.prepare("UPDATE asks SET due=min(due,?) WHERE request=?").run(at, request);
	}
	next(ask: Bound): Delivery | undefined {
		this.#db.prepare("DELETE FROM outbox WHERE request=? AND at<?").run(ask.request, Date.now() - OUTBOX_MS);
		const row = this.#db
			.prepare("SELECT person,name,text,sequence FROM outbox WHERE request=? ORDER BY sequence LIMIT 1")
			.get(ask.request) as Omit<Delivery, "request" | "conversation"> | undefined;
		return row && { ...row, request: ask.request, conversation: ask.conversation };
	}
	ack({ request, sequence }: Delivery) {
		this.#db.prepare("DELETE FROM outbox WHERE request=? AND sequence=?").run(request, sequence);
	}
}
