import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type ContactRow, CrmStore, type OrgRow, type PipelineRow, STAGES, sha256 } from "../crm-store.ts";

let root: string;
let DB: string;

let store: CrmStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "roam-crm-"));
	DB = join(root, "test.sqlite");
	store = new CrmStore(DB);
});

afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

const eml = (subject: string, id?: string) =>
	new TextEncoder().encode(
		[
			"From: Alex Example <fixture.person1@tech-recruitment.example>",
			"To: Jamie Example <owner@archive.example>",
			id ? `Message-ID: <${id}>` : "",
			`Subject: ${subject}`,
			"Date: Tue, 18 Aug 2026 19:47:12 +0100",
			"",
			"Body text.",
		]
			.filter(Boolean)
			.join("\r\n"),
	);

describe("raw archive", () => {
	test("round-trips the original bytes", () => {
		const raw = eml("Hello", "a@x");
		const { id, inserted } = store.putRaw(raw, { messageId: "a@x" });
		assert.equal(inserted, true);
		assert.deepEqual(store.getRaw(id), raw);
	});

	test("is idempotent on content hash", () => {
		const raw = eml("Hello", "a@x");
		const first = store.putRaw(raw, { messageId: "a@x" });
		const second = store.putRaw(raw, { messageId: "a@x" });
		assert.equal(second.inserted, false);
		assert.equal(second.id, first.id);
	});

	test("is idempotent on Message-ID when the bytes differ", () => {
		// Re-exported mail: same message, different trailing whitespace.
		const first = store.putRaw(eml("Hello", "a@x"), { messageId: "a@x" });
		const second = store.putRaw(new Uint8Array([...eml("Hello", "a@x"), 0x0a]), { messageId: "a@x" });
		assert.equal(second.inserted, false);
		assert.equal(second.id, first.id);
	});

	test("keeps messages with no Message-ID apart by content", () => {
		assert.equal(store.putRaw(eml("One")).inserted, true);
		assert.equal(store.putRaw(eml("Two")).inserted, true);
	});

	test("compresses", () => {
		const raw = new TextEncoder().encode(`Subject: x\r\n\r\n${"lorem ipsum ".repeat(2000)}`);
		const { id } = store.putRaw(raw);
		const stored = store.db
			.query<{ n: number; raw_bytes: number }, [number]>(
				"SELECT length(raw_gz) AS n, raw_bytes FROM messages WHERE id = ?",
			)
			.get(id)!;
		assert.equal(stored.raw_bytes, raw.byteLength);
		assert.ok(stored.n < raw.byteLength / 4);
	});
});

describe("reindex", () => {
	test("rebuilds derived columns from the stored bytes", async () => {
		// Imported with nothing derived at all, as a bad first parser would.
		const { id } = store.putRaw(eml("Powering Up", "a@x"));
		assert.equal(
			store.db.query<{ subject: string | null }, [number]>("SELECT subject FROM messages WHERE id = ?").get(id)!
				.subject,
			null,
		);

		// A later, better parser. This is the property the raw archive buys.
		const count = await store.reindex((raw) => {
			const text = new TextDecoder().decode(raw);
			return {
				messageId: text.match(/^Message-ID: <(.+)>$/m)?.[1],
				subject: text.match(/^Subject: (.+)$/m)?.[1],
				from: text.match(/^From: .*<(.+)>$/m)?.[1],
			};
		});

		assert.equal(count, 1);
		const row = store.db
			.query<{ subject: string | null; addr_from: string | null; message_id: string | null }, [number]>(
				"SELECT * FROM messages WHERE id = ?",
			)
			.get(id)!;
		assert.equal(row.subject, "Powering Up");
		assert.equal(row.addr_from, "fixture.person1@tech-recruitment.example");
		assert.equal(row.message_id, "a@x");
	});

	test("a parser failure preserves the last known-good derived index", async () => {
		const { id } = store.putRaw(eml("One", "a@x"), {
			messageId: "a@x",
			subject: "One",
			from: "fixture.person1@tech-recruitment.example",
		});
		const count = await store.reindex(() => {
			throw new Error("bad parser");
		});
		assert.equal(count, 0);
		assert.deepEqual(
			store.db
				.query<{ subject: string | null; addr_from: string | null }, [number]>(
					"SELECT subject, addr_from FROM messages WHERE id = ?",
				)
				.get(id),
			{
				subject: "One",
				addr_from: "fixture.person1@tech-recruitment.example",
			},
		);
	});

	test("preserves both messages if a reindex discovers a duplicate Message-ID", async () => {
		const first = store.putRaw(eml("Original"), { messageId: "same@example.com", subject: "Original" });
		const second = store.putRaw(eml("Unreadable envelope"), { subject: "Previous subject" });
		assert.equal(await store.reindex(() => ({ messageId: "same@example.com", subject: "Reparsed" })), 1);
		const rows = store.db
			.query<{ id: number; subject: string }, []>("SELECT id, subject FROM messages ORDER BY id")
			.all();
		assert.deepEqual(rows, [
			{ id: first.id, subject: "Reparsed" },
			{ id: second.id, subject: "Previous subject" },
		]);
	});
});

describe("contacts and orgs", () => {
	test("upserts an org by name, case-insensitively", () => {
		const a = store.upsertOrg("Example Firm", "search_firm", { tier: "A" });
		const b = store.upsertOrg("example firm", "search_firm", { domain: "tech-recruitment.example" });
		assert.equal(b, a);
		const row = store.db.query<OrgRow, [number]>("SELECT * FROM orgs WHERE id = ?").get(a)!;
		assert.equal(row.tier, "A");
		assert.equal(row.domain, "tech-recruitment.example");
	});

	test("associating a record without orgKind preserves a known classification", () => {
		const id = store.upsertOrg("Example Firm", "search_firm");
		assert.equal(store.upsertOrg("example firm"), id);
		assert.equal(
			store.db.query<{ kind: string }, [number]>("SELECT kind FROM orgs WHERE id = ?").get(id)!.kind,
			"search_firm",
		);
	});

	test("a new organisation with no explicit kind defaults to company", () => {
		const id = store.upsertOrg("NewCo");
		assert.equal(
			store.db.query<{ kind: string }, [number]>("SELECT kind FROM orgs WHERE id = ?").get(id)!.kind,
			"company",
		);
	});

	test("upserts a contact by email and does not clobber known fields", () => {
		const org = store.upsertOrg("Example Firm", "search_firm");
		const a = store.upsertContact("Alex Example", {
			email: "fixture.person1@tech-recruitment.example",
			orgId: org,
			role: "Consultant",
		});
		const b = store.upsertContact("Alex Example", {
			email: "FIXTURE.PERSON1@tech-recruitment.example",
			tier: "A",
		});
		assert.equal(b, a);
		const row = store.db.query<ContactRow, [number]>("SELECT * FROM contacts WHERE id = ?").get(a)!;
		assert.equal(row.role, "Consultant");
		assert.equal(row.tier, "A");
		assert.equal(row.org_id, org);
	});

	test("keeps contacts without an email distinct", () => {
		const a = store.upsertContact("Unknown Recruiter");
		const b = store.upsertContact("Unknown Recruiter");
		assert.notEqual(b, a);
	});
});

describe("pipelines", () => {
	test("defaults to the first stage of its kind", () => {
		const id = store.openPipeline("review", "Sample device X");
		const row = store.db.query<PipelineRow, [number]>("SELECT * FROM pipelines WHERE id = ?").get(id)!;
		assert.equal(row.stage, STAGES.review[0]);
	});

	test("rejects a stage from another domain", () => {
		assert.throws(() => store.openPipeline("job", "Example Firm", { stage: "returned" }), /unknown stage/);
	});

	test("closes on either terminal review stage", () => {
		const returned = store.openPipeline("review", "Sample device");
		store.advancePipeline(returned, "received", { due_back: "2026-10-01" });
		let row = store.db.query<PipelineRow, [number]>("SELECT * FROM pipelines WHERE id = ?").get(returned)!;
		assert.equal(row.closed_at, null);
		assert.equal(JSON.parse(row.meta).due_back, "2026-10-01");

		store.advancePipeline(returned, "returned");
		row = store.db.query<PipelineRow, [number]>("SELECT * FROM pipelines WHERE id = ?").get(returned)!;
		assert.notEqual(row.closed_at, null);
		// meta survives the transition
		assert.equal(JSON.parse(row.meta).due_back, "2026-10-01");

		const declined = store.openPipeline("review", "Unavailable Device");
		store.advancePipeline(declined, "declined", { declinedAt: "2026-08-29T19:00:00Z" });
		row = store.db.query<PipelineRow, [number]>("SELECT * FROM pipelines WHERE id = ?").get(declined)!;
		assert.notEqual(row.closed_at, null);
		assert.equal(JSON.parse(row.meta).declinedAt, "2026-08-29T19:00:00Z");
	});

	test("linking validates both sides before writing", () => {
		const pipeline = store.openPipeline("job", "Example Firm");
		const contact = store.upsertContact("Recruiter Example");
		assert.throws(() => store.linkContact(9999, contact), /no pipeline/);
		assert.throws(() => store.linkContact(pipeline, 9999), /no contact/);
		assert.equal(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM pipeline_contacts").get()!.n, 0);
	});

	test("amends notes and ref without disturbing what is already there", () => {
		const id = store.openPipeline("job", "Example Firm", { notes: "first pass", ref: "a.md" });

		// A plain stage change must not wipe the record of why it exists.
		store.advancePipeline(id, "applied");
		let row = store.db.query<PipelineRow, [number]>("SELECT * FROM pipelines WHERE id = ?").get(id)!;
		assert.equal(row.notes, "first pass");
		assert.equal(row.ref, "a.md");

		// What is learned after the fact replaces it.
		store.advancePipeline(id, "applied", undefined, { notes: "sent verbatim", ref: "b.md" });
		row = store.db.query<PipelineRow, [number]>("SELECT * FROM pipelines WHERE id = ?").get(id)!;
		assert.equal(row.notes, "sent verbatim");
		assert.equal(row.ref, "b.md");

		// One at a time leaves the other alone.
		store.advancePipeline(id, "applied", undefined, { notes: "replied" });
		row = store.db.query<PipelineRow, [number]>("SELECT * FROM pipelines WHERE id = ?").get(id)!;
		assert.equal(row.notes, "replied");
		assert.equal(row.ref, "b.md");
	});
});

describe("brief", () => {
	test("gathers one person across all three domains", () => {
		const org = store.upsertOrg("Example Firm", "search_firm", { tier: "A" });
		const contact = store.upsertContact("Alex Example", {
			email: "fixture.person1@tech-recruitment.example",
			orgId: org,
		});

		const job = store.openPipeline("job", "Sample role", { orgId: org });
		const engagement = store.openPipeline("engagement", "Advisory", { orgId: org });
		store.linkContact(job, contact, "introducer");
		store.linkContact(engagement, contact);

		store.putRaw(eml("Re: your note", "m1@x"), {
			messageId: "m1@x",
			from: "fixture.person1@tech-recruitment.example",
			to: "owner@archive.example",
			subject: "Re: your note",
			sentAt: "2026-08-19T10:00:00Z",
			direction: "in",
		});

		const brief = store.brief("fixture.person1@tech-recruitment.example")!;
		assert.equal(brief.contact.name, "Alex Example");
		assert.equal(brief.org?.name, "Example Firm");
		assert.deepEqual(brief.pipelines.map((p) => p.kind).sort(), ["engagement", "job"]);
		assert.equal(brief.messages.length, 1);
	});

	test("finds by partial name too", () => {
		store.upsertContact("Blake Example", { email: "fixture.person3@sample-firm.example" });
		assert.equal(store.brief("Example")!.contact.name, "Blake Example");
	});

	test("returns null for someone unknown", () => {
		assert.equal(store.brief("nobody@example.com"), null);
	});
});

describe("snooze", () => {
	test("silences a whole organisation until a date, without making it cold", () => {
		const org = store.upsertOrg("Sample Company", "company", { domain: "sample-company.example" });
		const contact = store.upsertContact("Casey Example", {
			email: "fixture.person4@sample-company.example",
			orgId: org,
			status: "active",
		});
		store.db.prepare("UPDATE contacts SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00Z", contact);
		assert.equal(
			store
				.due(30)
				.contacts.map((c) => c.id)
				.includes(contact),
			true,
		);

		const r = store.snooze({ org: "Sample Company" }, "2027-05-08", "Sample organisation note");
		assert.partialDeepStrictEqual(r, { kind: "org", name: "Sample Company", until: "2027-05-08" });
		assert.equal(
			store
				.due(30)
				.contacts.map((c) => c.id)
				.includes(contact),
			false,
		);

		// Still an active person at a known company. Only the timing changed.
		const after = store.brief("fixture.person4@sample-company.example")!;
		assert.equal(after.contact.status, "active");
		assert.equal(after.org?.notes?.includes("Sample organisation note"), true);
	});

	test("expires on its own", () => {
		const org = store.upsertOrg("Sample Company", "company");
		const c = store.upsertContact("Harper Example", {
			email: "fixture.person5@sample-company.example",
			orgId: org,
			status: "active",
		});
		store.db.prepare("UPDATE contacts SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00Z", c);
		store.snooze({ org: "Sample Company" }, "2026-02-01", "waiting on their side");
		assert.equal(
			store
				.due(30)
				.contacts.map((x) => x.id)
				.includes(c),
			true,
		);
	});

	test("one person can be snoozed without the rest of their employer", () => {
		const org = store.upsertOrg("Enterprise", "company");
		const a = store.upsertContact("Drew Example", {
			email: "fixture.person6@enterprise.example",
			orgId: org,
			status: "active",
		});
		const b = store.upsertContact("Wren Example", {
			email: "fixture.person7@enterprise.example",
			orgId: org,
			status: "active",
		});
		store.db.prepare("UPDATE contacts SET created_at = ? WHERE id IN (?, ?)").run("2026-01-01T00:00:00Z", a, b);

		store.snooze({ contact: "fixture.person6@enterprise.example" }, "2099-01-01", "on sabbatical");
		const ids = store.due(30).contacts.map((x) => x.id);
		assert.equal(ids.includes(a), false);
		assert.equal(ids.includes(b), true);
	});

	test("snoozes an addressless hand-made contact by id", () => {
		const id = store.upsertContact("Parker Example", { status: "active" });
		assert.partialDeepStrictEqual(store.snooze({ contactId: id }, "2027-01-01"), {
			kind: "contact",
			id,
			name: "Parker Example",
			until: "2027-01-01",
		});
	});

	test("refuses a date it cannot read", () => {
		store.upsertOrg("Example Meta", "company");
		assert.throws(() => store.snooze({ org: "Example Meta" }, "whenever"), /unparseable/);
	});
});

describe("due", () => {
	test("a pipeline opened at a terminal stage is already closed", () => {
		// History recorded after the fact: the thing is over before it is filed.
		const job = store.openPipeline("job", "Role that died with the budget", { stage: "closed" });
		let row = store.db
			.query<{ closed_at: string | null }, [number]>("SELECT closed_at FROM pipelines WHERE id = ?")
			.get(job)!;
		assert.notEqual(row.closed_at, null);
		assert.equal(
			store
				.due(0)
				.pipelines.map((p) => p.id)
				.includes(job),
			false,
		);

		const declined = store.openPipeline("review", "Unavailable Device", { stage: "declined" });
		row = store.db
			.query<{ closed_at: string | null }, [number]>("SELECT closed_at FROM pipelines WHERE id = ?")
			.get(declined)!;
		assert.notEqual(row.closed_at, null);
		assert.equal(
			store
				.due(0)
				.pipelines.map((p) => p.id)
				.includes(declined),
			false,
		);
	});

	test("surfaces stale open pipelines and leaves closed ones alone", () => {
		const org = store.upsertOrg("Example Vendor", "vendor");
		const stale = store.openPipeline("review", "Sample unit X", { orgId: org });
		const returned = store.openPipeline("review", "Old unit", { orgId: org });
		const declined = store.openPipeline("review", "Unavailable unit", { orgId: org });

		store.db
			.prepare("UPDATE pipelines SET opened_at = ? WHERE id IN (?, ?, ?)")
			.run("2026-01-01T00:00:00Z", stale, returned, declined);
		store.advancePipeline(returned, "returned");
		store.advancePipeline(declined, "declined");

		const ids = store.due(30).pipelines.map((p) => p.id);
		assert.equal(ids.includes(stale), true);
		assert.equal(ids.includes(returned), false);
		assert.equal(ids.includes(declined), false);
	});

	test("a recent message to anyone on the pipeline counts as a touch", () => {
		const org = store.upsertOrg("Example Firm", "company");
		const p = store.openPipeline("job", "Sample role", { orgId: org });
		const c = store.upsertContact("Recruiter Example", { email: "fixture.person8@people.example", orgId: org });
		store.linkContact(p, c, "recruiter");
		store.db.prepare("UPDATE pipelines SET opened_at = ? WHERE id = ?").run("2026-01-01T00:00:00Z", p);
		assert.equal(
			store
				.due(30)
				.pipelines.map((x) => x.id)
				.includes(p),
			true,
		);

		// The mail is the activity log. Nothing else has to be remembered.
		store.putRaw(eml("Re: the role", "role1@x"), {
			messageId: "role1@x",
			from: "fixture.person8@people.example",
			to: "owner@archive.example",
			subject: "Re: the role",
			sentAt: new Date().toISOString(),
			direction: "in",
		});
		assert.equal(
			store
				.due(30)
				.pipelines.map((x) => x.id)
				.includes(p),
			false,
		);
	});

	test("chases active contacts who have gone quiet, but not cold ones", () => {
		const active = store.upsertContact("Logan Example", {
			email: "fixture.person9@tech-recruitment.example",
			status: "active",
		});
		const cold = store.upsertContact("Cold Sender", {
			email: "noreply@blast.example",
			status: "cold",
		});
		store.db
			.prepare("UPDATE contacts SET created_at = ? WHERE id IN (?, ?)")
			.run("2026-01-01T00:00:00Z", active, cold);

		const ids = store.due(30).contacts.map((c) => c.id);
		assert.equal(ids.includes(active), true);
		assert.equal(ids.includes(cold), false);
	});
});

test("sha256 is stable", () => {
	assert.equal(
		sha256(new TextEncoder().encode("abc")),
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
	);
});

describe("finding a person by name", () => {
	test("every word matches, in any order and with anything in between", () => {
		store.upsertContact("Example, Steve", { email: "fixture.person10@example.com" });
		// The old single LIKE could only match a contiguous substring, so the way
		// a person actually signs their mail found nobody.
		assert.equal(store.brief("Steve Example")?.contact.email, "fixture.person10@example.com");
		assert.equal(store.brief("Example")?.contact.email, "fixture.person10@example.com");
		assert.equal(store.brief("fixture.person10@example.com")?.contact.email, "fixture.person10@example.com");
		assert.equal(store.brief("Steve Other"), null);
	});

	test("prefers the shortest name when several match", () => {
		store.upsertContact("Morgan Example", { email: "fixture.person11@sample-search-firm.example" });
		store.upsertContact("Morgan Example da Silva Pereira", { email: "fixture.person12@example.com" });
		assert.equal(store.brief("Morgan Example")?.contact.email, "fixture.person11@sample-search-firm.example");
	});
});

describe("amending a contact by id", () => {
	test("updates someone who has no address on file", () => {
		// upsertContact finds people by email, so this one used to be inserted a
		// second time instead of being updated.
		const id = store.upsertContact("Casey Example");
		assert.equal(store.updateContact(id, { role: "Senior Director", notes: "Sample region" }), true);
		const row = store.db.query<ContactRow, [number]>("SELECT * FROM contacts WHERE id = ?").get(id)!;
		assert.equal(row.role, "Senior Director");
		assert.equal(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM contacts").get()!.n, 1);
	});

	test("leaves out what was not supplied, and claims a new address", () => {
		const id = store.upsertContact("Casey Example", { email: "fixture.person4@sample-company.example", role: "VP" });
		store.updateContact(id, { notes: "writes in English" });
		const row = store.db.query<ContactRow, [number]>("SELECT * FROM contacts WHERE id = ?").get(id)!;
		assert.equal(row.role, "VP");
		assert.equal(row.notes, "writes in English");

		store.updateContact(id, { email: "fixture.person4@people.example" });
		assert.equal(store.addressesOf(id).includes("fixture.person4@people.example"), true);
	});

	test("refuses an id that is not there", () => {
		assert.equal(store.updateContact(9999, { notes: "x" }), false);
	});

	test("allows an explicit person/service classification correction", () => {
		const id = store.upsertContact("Shared Inbox", {
			email: "shared@example.com",
			kind: "service",
		});
		assert.equal(store.updateContact(id, { name: "Noah Example", kind: "person" }), true);
		assert.deepEqual(
			store.db
				.query<{ name: string; kind: string }, [number]>("SELECT name, kind FROM contacts WHERE id = ?")
				.get(id),
			{
				name: "Noah Example",
				kind: "person",
			},
		);
	});

	test("refuses to steal an address from another contact", () => {
		const alice = store.upsertContact("Alice", { email: "person-d@example.com" });
		const bob = store.upsertContact("Bob", { email: "person-e@example.com" });
		assert.throws(() => store.updateContact(bob, { email: "person-d@example.com" }), /already belongs to contact/);
		assert.equal(store.contactByAddress("person-d@example.com"), alice);
		assert.equal(store.contactByAddress("person-e@example.com"), bob);
		assert.equal(
			store.db.query<{ email: string | null }, [number]>("SELECT email FROM contacts WHERE id = ?").get(bob)!.email,
			"person-e@example.com",
		);
	});
});

describe("migration", () => {
	test("rewrites historical declined review rows from pitched to declined", () => {
		const id = store.openPipeline("review", "Historical decline", {
			stage: "pitched",
			meta: { declinedAt: "2026-08-18T01:16:16.000Z", outcome: "declined" },
		});
		store.db.prepare("UPDATE pipelines SET closed_at = ? WHERE id = ?").run("2026-08-29T18:51:21.000Z", id);

		store.db.exec("PRAGMA user_version = 0");
		store.close();
		store = new CrmStore(DB);

		const row = store.db
			.query<{ stage: string; closed_at: string | null; meta: string }, [number]>(
				"SELECT stage, closed_at, meta FROM pipelines WHERE id = ?",
			)
			.get(id)!;
		assert.equal(row.stage, "declined");
		assert.equal(row.closed_at, "2026-08-29T18:51:21.000Z");
		assert.equal(JSON.parse(row.meta).outcome, "declined");
	});
});

describe("dropping one message", () => {
	test("removes it and reports what went", () => {
		const { id } = store.putRaw(new TextEncoder().encode("raw"), { subject: "Later this year" });
		assert.equal(store.dropMessage(id)?.subject, "Later this year");
		assert.equal(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages").get()!.n, 0);
		assert.equal(store.dropMessage(id), null);
	});
});

// --- reading the archive without writing SQL -------------------------------

/**
 * Two search-firm contacts and one company contact, with mail in both
 * directions, so roster/next/thread/search have something to be wrong about.
 */
function seedBook(s: CrmStore) {
	s.addIdentity("owner@archive.example");
	const ez = s.upsertOrg("Example Firm", "search_firm");
	const ss = s.upsertOrg("Sample Firm", "search_firm");
	const ms = s.upsertOrg("Example Vendor", "company");

	const firstContact = s.upsertContact("Joao Example", {
		email: "fixture.person2@tech-recruitment.example",
		orgId: ez,
		status: "active",
	});
	const secondContact = s.upsertContact("Blake Example", {
		email: "fixture.person3@sample-firm.example",
		orgId: ss,
		status: "active",
	});
	const thirdContact = s.upsertContact("Casey Example", { orgId: ms, status: "active" });

	const put = (
		id: string,
		from: string,
		to: string,
		subject: string,
		sentAt: string,
		direction: "in" | "out",
		body: string,
		bulk = false,
	) =>
		s.putRaw(new TextEncoder().encode(`Subject: ${subject}\r\n\r\n${body}`), {
			messageId: id,
			from,
			to,
			subject,
			sentAt,
			direction,
			threadId: id.split("-")[0],
			bodyText: body,
			isBulk: bulk,
		});

	// A real two-way thread that then went silent for a year.
	put(
		"t1-a@x",
		"owner@archive.example",
		"fixture.person2@tech-recruitment.example",
		"Sample request",
		"2025-10-08T20:37:53Z",
		"out",
		"Please arrange a conversation.",
	);
	put(
		"t1-b@x",
		"fixture.person2@tech-recruitment.example",
		"owner@archive.example",
		"RE: Sample request",
		"2025-10-09T13:25:05Z",
		"in",
		"Available on Friday.",
	);
	// Someone who wrote once and was never answered.
	put(
		"t2-a@x",
		"fixture.person3@sample-firm.example",
		"owner@archive.example",
		"Opportunity",
		"2025-06-01T10:00:00Z",
		"in",
		"Sample opportunity you may like.",
	);
	return { ez, ss, ms, firstContact, secondContact, thirdContact };
}

describe("roster", () => {
	test("says whose move it is", () => {
		const { firstContact, secondContact } = seedBook(store);
		const rows = store.roster({ orgKind: "search_firm" });
		const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

		// They replied last and nobody answered: the move is ours.
		assert.equal(byId[firstContact].waiting_on, "us");
		assert.equal(byId[firstContact].inbound, 1);
		assert.equal(byId[firstContact].outbound, 1);
		assert.equal(byId[firstContact].org_name, "Example Firm");
		assert.ok((byId[firstContact].days_quiet ?? 0) > 300);

		assert.equal(byId[secondContact].waiting_on, "us");
		assert.equal(byId[secondContact].outbound, 0);
	});

	test("filters by organisation kind, and rolls up by org", () => {
		seedBook(store);
		assert.deepEqual(
			store.roster({ orgKind: "company" }).map((r) => r.name),
			["Casey Example"],
		);

		const orgs = store.roster({ orgKind: "search_firm", groupBy: "org" });
		const ez = orgs.find((o) => o.name === "Example Firm");
		assert.equal(ez?.contacts, 1);
		assert.equal(ez?.inbound, 1);
		assert.equal(ez?.outbound, 1);
	});

	test("a hand-made contact with no mail is present, not hidden", () => {
		const { thirdContact } = seedBook(store);
		const row = store.roster({ orgKind: "company" }).find((r) => r.id === thirdContact);
		assert.equal(row?.waiting_on, null);
		assert.equal(row?.days_quiet, null);
	});
});

describe("thread", () => {
	test("returns one conversation oldest first, with bodies", () => {
		const { firstContact } = seedBook(store);
		const { contact, messages } = store.thread({ contactId: firstContact });
		assert.equal(contact?.name, "Joao Example");
		assert.deepEqual(
			messages.map((m) => m.direction),
			["out", "in"],
		);
		assert.equal(messages[1].body_text.includes("Friday"), true);
	});

	test("trims long bodies per message", () => {
		const { firstContact } = seedBook(store);
		const [first] = store.thread({ contactId: firstContact, chars: 200 }).messages;
		assert.ok(first.body_text.length <= 220);
	});

	test("finds people by name as well as by id", () => {
		seedBook(store);
		assert.equal(store.thread({ query: "Joao" }).messages.length, 2);
		assert.throws(() => store.thread({ query: "Nobody At All" }));
	});
});

describe("search", () => {
	test("matches subject, body and address, and skips bulk", () => {
		seedBook(store);
		assert.equal(store.search({ query: "Friday" }).length, 1);
		assert.equal(store.search({ query: "Sample request", field: "subject" }).length, 2);
		assert.equal(store.search({ query: "tech-recruitment.example", field: "address" }).length, 2);
		assert.equal(store.search({ query: "Friday" })[0].snippet.includes("Friday"), true);
	});

	test("relationship queries do not match an address inside another address", () => {
		store.addIdentity("owner@archive.example");
		const firstPerson = store.upsertContact("Person B", { email: "person-b@example.com", status: "active" });
		const secondPerson = store.upsertContact("Person C", { email: "person-c@example.com", status: "active" });
		store.putRaw(eml("For Person C", "person-c@x"), {
			messageId: "person-c@x",
			from: "owner@archive.example",
			to: "person-c@example.com",
			subject: "For Person C",
			sentAt: "2025-01-01T00:00:00Z",
			direction: "out",
		});
		const rows = store.roster();
		assert.equal(rows.find((r) => r.id === firstPerson)?.outbound, 0);
		assert.equal(rows.find((r) => r.id === secondPerson)?.outbound, 1);
		assert.equal(store.thread({ contactId: firstPerson }).messages.length, 0);
		assert.equal(store.thread({ contactId: secondPerson }).messages.length, 1);
	});
});

describe("next", () => {
	test("ranks the person who is owed a reply above the one who was ignored", () => {
		const { firstContact, secondContact } = seedBook(store);
		const order = store.nextUp({ orgKind: "search_firm" }).map((r) => r.id);
		assert.equal(order[0], firstContact);
		assert.equal(order.includes(secondContact), true);
	});

	test("states a reason for each row", () => {
		const { firstContact } = seedBook(store);
		const top = store.nextUp({ orgKind: "search_firm" }).find((r) => r.id === firstContact);
		assert.equal(top!.why.includes("two-way thread"), true);
		assert.equal(top!.why.includes("unanswered since 2025-10-09"), true);
	});

	test("leaves snoozed people out", () => {
		const { firstContact } = seedBook(store);
		store.snooze({ contact: "fixture.person2@tech-recruitment.example" }, "2099-01-01", "on leave");
		assert.equal(
			store
				.nextUp({ orgKind: "search_firm" })
				.map((r) => r.id)
				.includes(firstContact),
			false,
		);
	});

	test("an org snooze covers everyone inside it", () => {
		seedBook(store);
		store.snooze({ org: "Example Firm" }, "2099-01-01", "no mandates this year");
		assert.equal(
			store
				.nextUp({ orgKind: "search_firm" })
				.map((r) => r.org_name)
				.includes("Example Firm"),
			false,
		);
	});

	test("a contact-level date overrides its organisation's snooze", () => {
		const { firstContact } = seedBook(store);
		store.snooze({ org: "Example Firm" }, "2099-01-01", "firm default");
		store.snooze({ contactId: firstContact }, "2020-01-01", "specific exception");
		assert.equal(
			store
				.nextUp({ orgKind: "search_firm" })
				.map((r) => r.id)
				.includes(firstContact),
			true,
		);
	});
});

describe("next: age is not urgency", () => {
	test("a warm thread from last year outranks an ancient one", () => {
		const s = store;
		s.addIdentity("owner@archive.example");
		const firm = s.upsertOrg("Example Search Firm", "search_firm");
		const recent = s.upsertContact("Casey Example", {
			email: "fixture.person20@sample-search-firm.example",
			orgId: firm,
			status: "active",
		});
		const ancient = s.upsertContact("Jordan Example", {
			email: "fixture.person21@other-firm.example",
			orgId: s.upsertOrg("Other Firm", "search_firm"),
			status: "active",
		});
		const put = (from: string, to: string, at: string, dir: "in" | "out", id: string) =>
			s.putRaw(new TextEncoder().encode(`Subject: x\r\n\r\nbody`), {
				messageId: id,
				from,
				to,
				subject: "x",
				sentAt: at,
				direction: dir,
				bodyText: "body",
			});
		const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

		put("owner@archive.example", "fixture.person20@sample-search-firm.example", days(320), "out", "r1@x");
		put("fixture.person20@sample-search-firm.example", "owner@archive.example", days(300), "in", "r2@x");
		put("owner@archive.example", "fixture.person21@other-firm.example", days(900), "out", "a1@x");
		put("fixture.person21@other-firm.example", "owner@archive.example", days(840), "in", "a2@x");

		const order = s.nextUp({ orgKind: "search_firm" }).map((r) => r.id);
		assert.equal(order[0], recent);
		assert.ok(order.indexOf(ancient) > 0);
	});

	test("someone written to this week is excluded rather than merely penalised", () => {
		const s = store;
		s.addIdentity("owner@archive.example");
		const firm = s.upsertOrg("Another Firm", "search_firm");
		const justSent = s.upsertContact("Jamie Example", {
			email: "fixture.person22@another-firm.example",
			orgId: firm,
			status: "active",
		});
		s.putRaw(new TextEncoder().encode("Subject: x\r\n\r\nbody"), {
			messageId: "k1@x",
			from: "owner@archive.example",
			to: "fixture.person22@another-firm.example",
			subject: "x",
			sentAt: new Date().toISOString(),
			direction: "out",
			bodyText: "body",
		});
		assert.equal(
			s
				.nextUp({ orgKind: "search_firm" })
				.map((r) => r.id)
				.includes(justSent),
			false,
		);
	});
});
