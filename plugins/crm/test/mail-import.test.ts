import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type ContactRow, CrmStore, proposeStatus } from "../crm-store.ts";
import { importFile, iterateMbox, looksLikeMbox, nameFromAddress, parseMessage } from "../mail-import.ts";

let root: string;
let MBOX: string;
let EML: string;

let store: CrmStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "roam-crm-import-"));
	MBOX = join(root, "mbox");
	EML = join(root, "test.eml");
	store = new CrmStore(":memory:");
	store.addIdentity("owner@archive.example", "personal");
});

afterEach(() => {
	store.close();
	rmSync(root, { recursive: true, force: true });
});

const bytes = (s: string) => new TextEncoder().encode(s);

const INBOUND = [
	"From: Alex Example <fixture.person1@tech-recruitment.example>",
	"To: Jamie Example <owner@archive.example>",
	"Subject: =?utf-8?B?UG93ZXJpbmcgVXAgLSBFeGFtcGxl?=",

	"Date: Tue, 18 Aug 2026 19:47:12 +0100",
	"Message-ID: <a1@tech-recruitment.example>",
	"Content-Type: text/plain; charset=utf-8",
	"Content-Transfer-Encoding: quoted-printable",
	"",
	"Hello Jamie, everything is well?",
].join("\r\n");

const OUTBOUND = [
	"From: Jamie Example <owner@archive.example>",
	"To: Alex Example <fixture.person1@tech-recruitment.example>",
	"Subject: Re: Powering Up",
	"Date: Wed, 19 Aug 2026 09:00:00 +0100",
	"Message-ID: <b1@archive.example>",
	"In-Reply-To: <a1@tech-recruitment.example>",
	"References: <a1@tech-recruitment.example>",
	"",
	"Thank you for the note.",
].join("\r\n");

const BLAST = [
	"From: Talent Team <no-reply@recruiterblast.example>",
	"To: owner@archive.example",
	"Subject: Exciting opportunity!!",
	"Date: Mon, 03 Aug 2026 08:00:00 +0000",
	"Message-ID: <c1@recruiterblast.example>",
	"List-Unsubscribe: <https://recruiterblast.example/u/123>",
	"Precedence: bulk",
	"",
	"We came across your profile.",
].join("\r\n");

describe("parseMessage", () => {
	test("decodes headers, bodies and dates", async () => {
		const d = await parseMessage(bytes(INBOUND), { identities: new Set(["owner@archive.example"]) });
		assert.equal(d.subject, "Powering Up - Example");
		assert.equal(d.from, "fixture.person1@tech-recruitment.example");
		assert.equal(d.to, "owner@archive.example");
		assert.equal(d.sentAt, "2026-08-18T18:47:12.000Z");
		assert.equal(d.bodyText?.trim(), "Hello Jamie, everything is well?");
		assert.equal(d.messageId, "a1@tech-recruitment.example");
	});

	test("derives direction from identities", async () => {
		const mine = new Set(["owner@archive.example"]);
		assert.equal((await parseMessage(bytes(INBOUND), { identities: mine })).direction, "in");
		assert.equal((await parseMessage(bytes(OUTBOUND), { identities: mine })).direction, "out");
	});

	test("cannot guess direction without identities", async () => {
		assert.equal((await parseMessage(bytes(INBOUND))).direction, null);
	});

	test("threads a reply onto its root", async () => {
		const a = await parseMessage(bytes(INBOUND));
		const b = await parseMessage(bytes(OUTBOUND));
		assert.equal(b.threadId, a.threadId);
		assert.equal(b.threadId, "a1@tech-recruitment.example");
	});

	test("flags bulk mail", async () => {
		assert.equal((await parseMessage(bytes(BLAST))).isBulk, true);
		assert.equal((await parseMessage(bytes(INBOUND))).isBulk, false);
	});

	test("flags a no-reply sender even without list headers", async () => {
		const d = await parseMessage(
			bytes("From: donotreply@jobs.example\r\nTo: owner@archive.example\r\nSubject: x\r\n\r\nx"),
		);
		assert.equal(d.isBulk, true);
	});
});

describe("iterateMbox", () => {
	test("recognises an Apple Mail mbox by content, not by name", async () => {
		// Apple Mail exports Career.mbox/mbox: the directory carries the
		// extension and the file has none.
		writeFileSync(
			MBOX,
			["From fixture.person1@tech-recruitment.example Tue Aug 18 19:47:12 2026", INBOUND].join("\n"),
		);
		assert.equal(await looksLikeMbox(MBOX), true);

		writeFileSync(EML, INBOUND);
		assert.equal(await looksLikeMbox(EML), false);
	});

	test("splits on the From separator and unescapes mboxrd", async () => {
		writeFileSync(
			MBOX,
			[
				"From fixture.person1@tech-recruitment.example Tue Aug 18 19:47:12 2026",
				INBOUND.replace(/\r\n/g, "\n"),
				">From the top, this line is escaped in the body.",
				"",
				"From owner@archive.example Wed Aug 19 09:00:00 2026",
				OUTBOUND.replace(/\r\n/g, "\n"),
				"",
			].join("\n"),
		);

		const messages: string[] = [];
		for await (const raw of iterateMbox(MBOX)) {
			messages.push(new TextDecoder("latin1").decode(raw));
		}

		assert.equal(messages.length, 2);
		assert.equal(messages[0].includes("From the top, this line is escaped"), true);
		assert.equal(messages[0].includes(">From the top"), false);
		assert.equal(messages[1].includes("Re: Powering Up"), true);
	});
});

describe("importFile", () => {
	test("imports an .eml and creates the contact", async () => {
		writeFileSync(EML, INBOUND);
		const result = await importFile(store, EML);
		assert.partialDeepStrictEqual(result, { seen: 1, imported: 1, duplicates: 0, failed: 0 });

		const contact = store.db.query<ContactRow, []>("SELECT * FROM contacts").all();
		assert.equal(contact.length, 1);
		assert.equal(contact[0].email, "fixture.person1@tech-recruitment.example");
		assert.equal(contact[0].name, "Alex Example");
		assert.equal(contact[0].status, "unreviewed");
	});

	test("does not create a contact for your own address", async () => {
		writeFileSync(EML, OUTBOUND);
		await importFile(store, EML);
		const emails = store.db
			.query<{ email: string | null }, []>("SELECT email FROM contacts")
			.all()
			.map((c) => c.email);
		assert.equal(emails.includes("owner@archive.example"), false);
		assert.equal(emails.includes("fixture.person1@tech-recruitment.example"), true);
	});

	test("re-importing the same file changes nothing", async () => {
		writeFileSync(EML, INBOUND);
		await importFile(store, EML);
		const second = await importFile(store, EML);
		assert.partialDeepStrictEqual(second, { seen: 1, imported: 0, duplicates: 1 });
		assert.equal(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages").get()!.n, 1);
	});

	test("names a contact from the display name, not the opaque address", async () => {
		// Careers InMail and every ATS relay address is a token. The header's
		// display name is the only trace of who the person is.
		writeFileSync(
			EML,
			[
				"From: Jamie Example <owner@archive.example>",
				"To: Ana Example <fixture-mail-relay-1@careers.example>",
				"Subject: Re: your message",
				"Date: Wed, 19 Aug 2026 09:00:00 +0100",
				"Message-ID: <c1@archive.example>",
				"",
				"Thank you for getting in touch.",
			].join("\r\n"),
		);
		await importFile(store, EML);

		const contact = store.db.query<ContactRow, []>("SELECT * FROM contacts").get()!;
		assert.equal(contact.name, "Ana Example");
		assert.equal(contact.email, "fixture-mail-relay-1@careers.example");
	});

	test("a later display name replaces one invented from the address", async () => {
		writeFileSync(
			EML,
			[
				"From: <harper.example@example.net>",
				"To: owner@archive.example",
				"Subject: Hello",
				"Message-ID: <d1@sample-company.example>",
				"",
				"Hi",
			].join("\r\n"),
		);
		await importFile(store, EML);
		assert.equal(store.db.query<{ name: string }, []>("SELECT name FROM contacts").get()!.name, "Harper Example");

		writeFileSync(
			EML,
			[
				"From: Harper W. Example <harper.example@example.net>",
				"To: owner@archive.example",
				"Subject: Again",
				"Message-ID: <d2@sample-company.example>",
				"",
				"Hi",
			].join("\r\n"),
		);
		await importFile(store, EML);
		assert.equal(store.db.query<{ name: string }, []>("SELECT name FROM contacts").get()!.name, "Harper W. Example");
	});

	test("keeps a message it cannot parse", async () => {
		writeFileSync(EML, "\x00\x01 not mail at all");
		const result = await importFile(store, EML);
		assert.equal(result.failed, 0);
		assert.equal(store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM messages").get()!.n, 1);
	});
});

describe("triage", () => {
	test("reciprocity outranks volume", async () => {
		writeFileSync(
			MBOX,
			[
				"From x Tue Aug 18 19:47:12 2026",
				INBOUND.replace(/\r\n/g, "\n"),
				"",
				"From x Wed Aug 19 09:00:00 2026",
				OUTBOUND.replace(/\r\n/g, "\n"),
				"",
				"From x Mon Aug 03 08:00:00 2026",
				BLAST.replace(/\r\n/g, "\n"),
				"",
			].join("\n"),
		);

		await importFile(store, MBOX);
		const evidence = store.triageEvidence();

		const person = evidence.find((e) => e.email?.includes("tech-recruitment"))!;
		const blast = evidence.find((e) => e.email?.includes("recruiterblast"))!;

		// One inbound, one outbound: a correspondent.
		assert.equal(person.sent, 1);
		assert.equal(person.proposed, "active");

		// Louder, never answered, machine-sent.
		assert.equal(blast.sent, 0);
		assert.equal(blast.bulk, 1);
		assert.equal(blast.proposed, "cold");
	});

	test("applyTriage leaves reviewed contacts alone", async () => {
		writeFileSync(EML, BLAST);
		await importFile(store, EML);

		const id = store.db.query<{ id: number }, []>("SELECT id FROM contacts").get()!.id;
		store.db.prepare("UPDATE contacts SET status = 'active' WHERE id = ?").run(id);

		store.applyTriage();
		assert.equal(
			store.db.query<{ status: string }, [number]>("SELECT status FROM contacts WHERE id = ?").get(id)!.status,
			"active",
		);
	});

	test("applies proposals to unreviewed contacts", async () => {
		writeFileSync(EML, BLAST);
		await importFile(store, EML);
		store.applyTriage();
		assert.equal(store.db.query<{ status: string }, []>("SELECT status FROM contacts").get()!.status, "cold");
	});
});

describe("proposeStatus", () => {
	test("anyone you wrote to is active", () => {
		assert.equal(proposeStatus(1, 0, 0), "active");
		assert.equal(proposeStatus(1, 50, 50), "active");
	});

	test("unanswered bulk is cold", () => {
		assert.equal(proposeStatus(0, 3, 3), "cold");
	});

	test("a one-off you never answered is cold", () => {
		assert.equal(proposeStatus(0, 1, 0), "cold");
	});

	test("persistent non-bulk mail you never answered needs a human", () => {
		assert.equal(proposeStatus(0, 4, 0), "unreviewed");
	});
});

test("nameFromAddress", () => {
	assert.equal(nameFromAddress("alex.example@example.net"), "Alex Example");
	assert.equal(nameFromAddress("person.example@example.net"), "Person Example");
	assert.equal(nameFromAddress("first_last-x@example.test"), "First Last X");
});

test("keeps high-bit mbox bytes when restoring an mboxrd-escaped body", async () => {
	const mime = Buffer.concat([
		Buffer.from("Subject: fixture\r\n\r\nFrom the body: "),
		Buffer.from([0x80, 0x94, 0x9f, 0x0a]),
	]);
	writeFileSync(
		MBOX,
		Buffer.concat([
			Buffer.from("From fixture Sat Aug 1 08:00:00 2026\nSubject: fixture\r\n\r\n>From the body: "),
			Buffer.from([0x80, 0x94, 0x9f, 0x0a]),
		]),
	);
	const messages: Uint8Array[] = [];
	for await (const bytes of iterateMbox(MBOX)) messages.push(bytes);
	assert.equal(messages.length, 1);
	const [raw] = messages;
	assert.deepEqual(Buffer.from(raw), mime);
	await importFile(store, MBOX);
	assert.deepEqual(Buffer.from(store.getRaw(1)!), mime);
});
