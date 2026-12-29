import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type ContactRow, CrmStore } from "../crm-store.ts";
import {
	applyMerges,
	applyMessageDuplicates,
	applyOrgs,
	findServiceAddresses,
	markServices,
	proposeMerges,
	proposeMessageDuplicates,
	proposeOrgs,
	samePerson,
} from "../enrich.ts";

import * as op from "../operations.ts";

let root: string;
let DB: string;
let store: CrmStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "roam-crm-"));
	DB = join(root, "test.sqlite");
	store = new CrmStore(DB);
	store.addIdentity("owner@archive.example", "personal");
});

afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

const bytes = (s: string) => new TextEncoder().encode(s);

/** Put a message in the archive with just enough derived data to be counted. */
function message(from: string, fromName: string | null, to: string, subject: string) {
	store.putRaw(bytes(`Subject: ${subject}\r\nMessage-ID: <${subject}@x>\r\n\r\nbody`), {
		messageId: `${subject}@x`,
		from,
		fromName,
		to,
		subject,
		direction: from === "owner@archive.example" ? "out" : "in",
		sentAt: "2026-08-01T10:00:00Z",
	});
}

describe("service addresses", () => {
	test("an address that signs itself with two names is not a person", () => {
		message("hit-reply@careers.example", "Paul Example", "owner@archive.example", "one");
		message("hit-reply@careers.example", "Josh Example", "owner@archive.example", "two");
		message("fixture.person5@sample-company.example", "Harper Example", "owner@archive.example", "three");

		const shared = findServiceAddresses(store);
		assert.deepEqual(
			shared.map((s) => s.address),
			["hit-reply@careers.example"],
		);
	});

	test("display-name variants for one person do not make the address a service", () => {
		message("fixture.person13@people.example", "NOAH EXAMPLE", "owner@archive.example", "short");
		message("fixture.person13@people.example", "Noah Fernando de Example", "owner@archive.example", "full");

		assert.deepEqual(findServiceAddresses(store), []);
	});

	test("marking one renames it after its domain and never calls it active", () => {
		const id = store.upsertContact("Paul Example", { email: "hit-reply@careers.example" });
		message("hit-reply@careers.example", "Paul Example", "owner@archive.example", "one");
		message("hit-reply@careers.example", "Josh Example", "owner@archive.example", "two");
		// Replying through a relay does not make the relay a correspondent.
		message("owner@archive.example", "Jamie Example", "hit-reply@careers.example", "reply");

		assert.equal(markServices(store), 1);
		const row = store.db.query<ContactRow, [number]>("SELECT * FROM contacts WHERE id = ?").get(id)!;
		assert.equal(row.kind, "service");
		assert.equal(row.name, "Careers");

		const proposed = store.triageEvidence().find((e) => e.id === id)!;
		assert.equal(proposed.sent, 1);
		assert.equal(proposed.proposed, "cold");
	});
	test("an address that says nobody reads it is not a person either", () => {
		const a = store.upsertContact("No Reply", { email: "no-reply@sample-company.example" });
		const b = store.upsertContact("No Reply", { email: "no_reply@recruiting.example" });
		store.upsertContact("Samplejobs Talent Acquisition", { email: "talent-acquisition_ww@samplejobs.example" });
		assert.equal(markServices(store), 3);

		const names = store.db.query<{ name: string }, []>("SELECT name FROM contacts ORDER BY id").all();
		assert.deepEqual(
			names.map((n) => n.name),
			["Sample Company", "Recruiting", "Samplejobs"],
		);
		// And so two unrelated systems are never merged into one "No Reply".
		assert.deepEqual(proposeMerges(store), []);
		assert.notEqual(a, b);
	});
});

describe("samePerson", () => {
	test("matches across accents, case and shortened given names", () => {
		assert.equal(samePerson("Sara Álice", "Sara Alice"), true);
		assert.equal(samePerson("Steven Matthew Example", "Steve Example"), true);
		assert.equal(samePerson("NOAH EXAMPLE", "Noah Fernando de Example"), true);
	});

	test("refuses different surnames and single names", () => {
		assert.equal(samePerson("Sara Alice", "Sara Other"), false);
		assert.equal(samePerson("Amber", "Amber"), false);
		assert.equal(samePerson("Joao Example", "Maria Example"), false);
	});

	test("an employer in the display name is not a surname", () => {
		// Two different people, both signed "<name>, ExampleCorp" by the directory.
		assert.equal(
			samePerson(
				"Alex Sá, ExampleCorp",
				"Alex Cabral, ExampleCorp",
				"fixture.person17@examplecorp.example",
				"fixture.person16@examplecorp.example",
			),
			false,
		);
	});

	test("a department is not a person, however identically it is named", () => {
		assert.equal(
			samePerson(
				"ExampleCorp Talent Acquisition",
				"Samplejobs Talent Acquisition",
				"talentattractionandacquisition@examplecorp.example",
				"talent-acquisition_ww@samplejobs.example",
			),
			false,
		);
	});
});

describe("merging", () => {
	test("requires a fresh preview when contact merge targets change", () => {
		store.upsertContact("Alex Person", { email: "person-a@example.com" });
		const id = store.upsertContact("Alex Person", { email: "person-a@example.org" });
		const batch = op.duplicates(store, {});
		assert.equal(batch.total, 1);
		store.updateContact(id, { name: "Jamie Person" });
		assert.throws(
			() => op.applyDuplicates(store, { apply: true, previewHash: batch.previewHash }),
			/targets changed/,
		);
		assert.equal(op.stats(store).contacts, 2);
	});
	test("keeps the corporate address and folds the relay into it", () => {
		const corporate = store.upsertContact("Steven Matthew Example", {
			email: "fixture.person23@people.example",
			status: "active",
		});
		const relay = store.upsertContact("Steve Example", {
			email: "fixture-mail-relay-3@careers.example",
		});

		const [proposal] = proposeMerges(store);
		assert.equal(proposal.keep.id, corporate);
		assert.equal(proposal.drop.id, relay);

		applyMerges(store, [proposal]);
		assert.deepEqual(store.addressesOf(corporate).sort(), [
			"fixture-mail-relay-3@careers.example",
			"fixture.person23@people.example",
		]);
		assert.equal(store.db.query<ContactRow, [number]>("SELECT * FROM contacts WHERE id = ?").get(relay), null);
	});

	test("the survivor keeps the stronger judgement", () => {
		const cold = store.upsertContact("Noah Example", {
			email: "fixture.person14@careers.example",
			status: "cold",
		});
		const active = store.upsertContact("Noah Fernando de Example", {
			email: "fixture.person13@people.example",
			status: "active",
		});
		applyMerges(store, proposeMerges(store));
		const row = store.db.query<ContactRow, [number]>("SELECT * FROM contacts WHERE id = ?").get(active)!;
		assert.equal(row.status, "active");
		assert.ok(cold > 0);
	});

	test("mail sent to a merged address still counts towards the person", () => {
		const corporate = store.upsertContact("Sara Alice", { email: "fixture.person15@people.example" });
		store.upsertContact("Sara Alice", { email: "candidate-c2@careers.example" });
		message("fixture.person15@people.example", "Sara Alice", "owner@archive.example", "one");
		message("owner@archive.example", "Jamie Example", "candidate-c2@careers.example", "two");

		applyMerges(store, proposeMerges(store));
		const evidence = store.triageEvidence().find((e) => e.id === corporate)!;
		assert.equal(evidence.received, 1);
		assert.equal(evidence.sent, 1);
		assert.equal(evidence.proposed, "active");
		assert.equal(store.brief("candidate-c2@careers.example")!.contact.id, corporate);
	});
});

describe("orgs", () => {
	test("infers an employer from the domain, and spells it properly", () => {
		store.upsertContact("Alex Example", { email: "fixture.person1@tech-recruitment.example" });
		store.upsertContact("Joao Example", { email: "fixture.person2@tech-recruitment.example" });
		store.upsertContact("Harper Example", { email: "fixture.person5@sample-company.example" });

		const proposals = proposeOrgs(store);
		assert.partialDeepStrictEqual(proposals[0], {
			domain: "tech-recruitment.example",
			name: "Tech Recruitment",
			kind: "search_firm",
			contacts: 2,
		});
		assert.partialDeepStrictEqual(
			proposals.find((p) => p.domain === "sample-company.example"),
			{
				name: "Sample Company",
				kind: "company",
			},
		);

		assert.equal(applyOrgs(store, proposals), 3);
		assert.equal(store.brief("fixture.person1@tech-recruitment.example")!.org?.name, "Tech Recruitment");
	});

	test("free mail and relays imply no employer at all", () => {
		store.upsertContact("Mara Example", { email: "fixture.person18@free-mail.example" });
		store.upsertContact("Someone", { email: "fixture-mail-relay-2@careers.example" });
		store.upsertContact("Candidate", { email: "x@careers.example" });
		assert.deepEqual(proposeOrgs(store), []);
	});
});

describe("forget", () => {
	test("removes the person and every message they appear in", () => {
		const id = store.upsertContact("Mara Example", { email: "fixture.person18@free-mail.example" });
		store.addAddress(id, "fixture.person18@personal.example");
		message("fixture.person18@free-mail.example", "Mara Example", "owner@archive.example", "personal");
		message("owner@archive.example", "Jamie Example", "fixture.person18@personal.example", "reply");
		message("fixture.person5@sample-company.example", "Harper Example", "owner@archive.example", "work");

		assert.deepEqual(store.forget(id), { messages: 2, addresses: 2 });
		assert.equal(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages").get()!.n, 1);
		assert.equal(store.brief("fixture.person18@free-mail.example"), null);
	});

	test("preserves an organisation and its notes after removing its last contact", () => {
		const org = store.upsertOrg("Example Portugal", "company", {
			domain: "portugal.example",
			notes: "Independent org notes",
		});
		const keep = store.upsertOrg("Sample Company", "company", { domain: "sample-company.example" });
		store.upsertContact("Harper Example", { email: "fixture.person5@sample-company.example", orgId: keep });
		const id = store.upsertContact("Casey Example", {
			email: "fixture.person19@portugal.example",
			orgId: org,
		});

		store.forget(id);
		assert.deepEqual(
			store.db.query<{ name: string; notes: string | null }, []>("SELECT name, notes FROM orgs ORDER BY name").all(),
			[
				{ name: "Example Portugal", notes: "Independent org notes" },
				{ name: "Sample Company", notes: null },
			],
		);
	});
});

describe("the same mail archived twice", () => {
	/** A draft has no Message-Id; the copy out of a Sent folder does. */
	function copy(messageId: string | null, body: string, sentAt: string, source: string) {
		store.putRaw(
			new TextEncoder().encode(`X-Envelope: ${source}\r\n\r\n${body}`),
			{
				messageId: messageId ?? undefined,
				from: "owner@archive.example",
				to: "fixture.person22@another-firm.example",
				subject: "Later this year",
				direction: "out",
				sentAt,
				bodyText: body,
			},
			source,
		);
	}

	test("applies only the reviewed batch, rejects stale previews and leaves attachments alone", () => {
		for (const source of ["one", "two", "three"]) copy(null, "same body", "2026-08-27T16:30:30Z", source);
		const batch = op.messages(store, { limit: 1 });
		assert.equal(batch.total, 2);
		const args = { apply: true, limit: 1, previewHash: batch.previewHash } as const;
		assert.equal(op.applyMessages(store, args).dropped, 1);
		assert.throws(() => op.applyMessages(store, args), /targets changed/);
		assert.equal(op.stats(store).messages, 2);
		store.db.exec("UPDATE messages SET has_attachments=1 WHERE id=1");
		assert.equal(op.messages(store, {}).total, 0);
	});
	test("a deletion preview cannot be replayed against replacement mail", () => {
		copy(null, "first", "2026-08-27T16:30:30Z", "one");
		const { previewHash } = op.dropPreview(store, { messageId: 1 });
		const args = { messageId: 1, apply: true, previewHash } as const;
		op.drop(store, args);
		copy(null, "replacement", "2026-08-27T16:30:30Z", "one");
		assert.throws(() => op.drop(store, args), /targets changed/);
		assert.equal(op.stats(store).messages, 1);
	});
	test("keeps the copy carrying a Message-Id", () => {
		copy(null, "Hello Jamie,\n\nEverything is well.", "2026-08-27T16:30:30Z", "draft.eml");
		copy("message@archive.example", "Hello Jamie,\n\nEverything is well.", "2026-08-27T16:31:54Z", "sent.eml");

		const [proposal] = proposeMessageDuplicates(store);
		assert.equal(proposal.keep.message_id, "message@archive.example");
		assert.equal(proposal.drop.source_file, "draft.eml");
		assert.match(proposal.because, /Message-Id/);

		assert.equal(applyMessageDuplicates(store, [proposal]), 1);
		const left = store.db
			.query<{ id: number; message_id: string | null }, []>("SELECT id, message_id FROM messages")
			.all();
		assert.equal(left.length, 1);
		assert.equal(left[0].message_id, "message@archive.example");
	});

	test("whitespace and line endings do not make two mails", () => {
		copy(null, "Hello Jamie,\r\n\r\nEverything   is well?", "2026-08-27T16:30:30Z", "draft.eml");
		copy("message@archive.example", "Hello Jamie,\n\nEverything is well?", "2026-08-27T16:31:54Z", "sent.eml");
		assert.equal(proposeMessageDuplicates(store).length, 1);
	});

	test("a different body is a different mail", () => {
		copy(null, "Hello Jamie,", "2026-08-27T16:30:30Z", "draft.eml");
		copy("message@archive.example", "Hello Jamie, and one more line.", "2026-08-27T16:31:54Z", "sent.eml");
		assert.deepEqual(proposeMessageDuplicates(store), []);
	});

	test("messages nobody could parse are left alone", () => {
		// Every unparsed message has an empty body; grouping on that would propose
		// deleting the whole unreadable half of the archive.
		store.putRaw(new TextEncoder().encode("garbage one"), { subject: "?" });
		store.putRaw(new TextEncoder().encode("garbage two"), { subject: "?" });
		assert.deepEqual(proposeMessageDuplicates(store), []);
	});
});

describe("an identical body is not enough on its own", () => {
	function reminder(messageId: string, sentAt: string) {
		store.putRaw(new TextEncoder().encode(`X: ${messageId}\r\n\r\nreminder`), {
			messageId,
			from: "fixture.person5@sample-company.example",
			to: "owner@archive.example",
			subject: "Reminder - Your Interview with Sample Company",
			direction: "in",
			sentAt,
			bodyText: "Wed Jan 7, 2026 at 6:30PM (WET)",
		});
	}

	test("automated reminders hours apart are two real events", () => {
		// Sample Company chased twice on the same day, word for word. Dropping one would
		// erase the fact that their system had to chase.
		reminder("first@geopod", "2026-01-07T15:32:46Z");
		reminder("second@geopod", "2026-01-07T18:26:02Z");
		assert.deepEqual(proposeMessageDuplicates(store), []);
	});

	test("copies minutes apart are one mail under two envelopes", () => {
		reminder("first@geopod", "2026-01-07T15:32:46Z");
		reminder("second@geopod", "2026-01-07T15:34:10Z");
		assert.equal(proposeMessageDuplicates(store).length, 1);
	});

	test("the window is adjustable when the archive disagrees", () => {
		reminder("first@geopod", "2026-01-07T15:32:46Z");
		reminder("second@geopod", "2026-01-07T18:26:02Z");
		assert.equal(proposeMessageDuplicates(store, 24 * 60).length, 1);
	});

	test("an undated copy is never paired with a dated one", () => {
		store.putRaw(new TextEncoder().encode("a"), {
			from: "x@example.test",
			to: "owner@archive.example",
			subject: "s",
			direction: "in",
			bodyText: "same words",
		});
		reminder("dated@geopod", "2026-01-07T15:32:46Z");
		store.putRaw(new TextEncoder().encode("b"), {
			from: "x@example.test",
			to: "owner@archive.example",
			subject: "s",
			direction: "in",
			bodyText: "same words",
		});
		// The two undated ones match each other and nothing else.
		const proposals = proposeMessageDuplicates(store);
		assert.equal(proposals.length, 1);
		assert.equal(proposals[0].keep.sent_at, null);
		assert.equal(proposals[0].drop.sent_at, null);
	});
});

test("bulk senders are left out: repetition is what machines do", () => {
	for (const [mid, at] of [
		["a@g", "2025-10-07T19:49:42Z"],
		["b@g", "2025-10-07T19:51:22Z"],
	]) {
		store.putRaw(new TextEncoder().encode(`X: ${mid}\r\n\r\nack`), {
			messageId: mid,
			from: "noreply@bulk.example",
			to: "archive-fixture@example.net",
			subject: "Thanks for applying to Example",
			direction: "in",
			sentAt: at,
			bodyText: "Thanks for applying. We will be in touch.",
			isBulk: true,
		});
	}
	// Three applications submitted back to back produce three identical
	// acknowledgements. Body comparison cannot tell that from one mail filed
	// three times, so it must not try.
	assert.deepEqual(proposeMessageDuplicates(store), []);
});
