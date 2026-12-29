import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import {
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENT_INDEX,
	MAX_ATTACHMENT_MESSAGE_BYTES,
	MAX_RAW_MESSAGE_BYTES,
	readAttachments,
	safeAttachmentName,
} from "../attachments.ts";
import { CrmStore } from "../crm-store.ts";
import { attachment, attachments, raw } from "../operations.ts";

let dir: string;
let store: CrmStore;

before(async () => {
	dir = await mkdtemp(join(tmpdir(), "crm-attachments-test-"));
	store = new CrmStore(join(dir, "crm.sqlite"));
});

after(async () => {
	store?.close();
	if (dir) await rm(dir, { recursive: true, force: true });
});

function mimeWithAttachments(
	files: { name: string; bytes: Uint8Array; mimeType?: string }[],
	subject = "Attachment test",
) {
	const parts = [
		"From: Sender <sender@example.test>",
		"To: Recipient <recipient@example.test>",
		`Message-ID: <${subject.replace(/\s+/g, "-")}@example.test>`,
		`Subject: ${subject}`,
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="crm-bound"',
		"",
		"--crm-bound",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Synthetic body.",
	];
	for (const file of files) {
		parts.push(
			"--crm-bound",
			`Content-Type: ${file.mimeType ?? "application/octet-stream"}`,
			`Content-Disposition: attachment; filename="${file.name}"`,
			"Content-Transfer-Encoding: base64",
			"",
			Buffer.from(file.bytes).toString("base64"),
		);
	}
	parts.push("--crm-bound--", "");
	return Buffer.from(parts.join("\r\n"));
}

it("lists metadata and returns exact binary attachment bytes without changing raw mail", async () => {
	const first = new Uint8Array([0, 1, 2, 3, 254, 255]);
	const second = new TextEncoder().encode("second attachment");
	const raw = mimeWithAttachments([
		{ name: "../../report.bin", bytes: first },
		{ name: "notes.txt", bytes: second, mimeType: "text/plain" },
	]);
	const { id } = store.putRaw(raw, { messageId: "attachments@example.test", hasAttachments: true });
	const listed = await attachments(store, { messageId: id });
	assert.equal(listed.messageId, id);
	assert.equal(listed.total, 2);
	assert.equal(listed.truncated, false);
	assert.deepEqual(
		listed.attachments.map(({ index, name, mimeType, bytes }) => ({ index, name, mimeType, bytes })),
		[
			{ index: 0, name: "report.bin", mimeType: "application/octet-stream", bytes: 6 },
			{ index: 1, name: "notes.txt", mimeType: "text/plain", bytes: 17 },
		],
	);
	const metadata = await attachment(store, { messageId: id, attachmentIndex: 0, includeData: false });
	assert.equal(metadata.data, undefined);
	assert.equal(metadata.messageId, id);
	const downloaded = await attachment(store, { messageId: id, attachmentIndex: 0, includeData: true });
	assert.deepEqual(downloaded.data, first);
	assert.deepEqual(store.getRaw(id), new Uint8Array(raw));

	const limited = await attachments(store, { messageId: id, limit: 1 });
	assert.equal(limited.attachments.length, 1);
	assert.equal(limited.total, 2);
	assert.equal(limited.truncated, true);
	await assert.rejects(attachment(store, { messageId: id, attachmentIndex: 99 }), /attachment not found/);
	await assert.rejects(attachments(store, { messageId: 999999 }), /message not found/);
});

it("truncates Unicode filenames and removes display controls", () => {
	const name = safeAttachmentName("😀".repeat(300), 0);
	assert.equal(name, "😀".repeat(255));
	assert.equal(Array.from(name).length, 255);
	assert.equal(safeAttachmentName("report\u202E.txt", 0), "report_.txt");
	assert.equal(safeAttachmentName("report\u2066.txt", 0), "report_.txt");
});

it("refuses normalized calendar attachments instead of returning altered bytes", async () => {
	const raw = mimeWithAttachments(
		[
			{
				name: "invite.ics",
				bytes: new TextEncoder().encode("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"),
				mimeType: "text/calendar",
			},
		],
		"Calendar attachment test",
	);
	const { id } = store.putRaw(raw, { messageId: "calendar@example.test", hasAttachments: true });
	await assert.rejects(attachments(store, { messageId: id }), /Calendar attachments are refused/);
	await assert.rejects(
		attachment(store, { messageId: id, attachmentIndex: 0, includeData: true }),
		/Calendar attachments are refused/,
	);
	assert.deepEqual(store.getRaw(id), new Uint8Array(raw));
});

it("allows the declared maximum attachment index", async () => {
	const files = Array.from({ length: MAX_ATTACHMENT_INDEX + 1 }, (_, index) => ({
		name: `file-${index}.bin`,
		bytes: new Uint8Array([index % 256]),
	}));
	const parsed = await readAttachments(mimeWithAttachments(files));
	assert.equal(parsed.length, MAX_ATTACHMENT_INDEX + 1);
	assert.equal(parsed.at(-1)?.index, MAX_ATTACHMENT_INDEX);
});

it("bounds decoded raw mail before parsing attachments", async () => {
	const raw = new Uint8Array(MAX_ATTACHMENT_MESSAGE_BYTES + 1);
	const { id } = store.putRaw(raw, { messageId: "oversized-raw@example.test" });
	await assert.rejects(attachments(store, { messageId: id }), /attachment parsing limit/);
});

it("keeps raw previews Unicode-safe and bounds them before decompression", async () => {
	const prefix = "a".repeat(23_999);
	const text = `${prefix}😀tail`;
	const { id } = store.putRaw(new TextEncoder().encode(text), { messageId: "raw-preview@example.test" });
	const preview = raw(store, { messageId: id });
	assert.equal(preview.text, `${prefix}😀`);
	assert.equal(Array.from(preview.text).length, 24_000);
	assert.equal(preview.truncated, true);

	const oversized = new Uint8Array(MAX_RAW_MESSAGE_BYTES + 1);
	const large = store.putRaw(oversized, { messageId: "oversized-raw-preview@example.test" });
	assert.throws(() => raw(store, { messageId: large.id }), /raw preview limit/);
});

it("refuses attachments above the bounded binary transfer limit", async () => {
	const raw = mimeWithAttachments(
		[{ name: "too-large.bin", bytes: new Uint8Array(MAX_ATTACHMENT_BYTES + 1) }],
		"Large attachment test",
	);
	const { id } = store.putRaw(raw, { messageId: "large-attachment@example.test", hasAttachments: true });
	const listed = await attachments(store, { messageId: id });
	assert.equal(listed.attachments[0]?.bytes, MAX_ATTACHMENT_BYTES + 1);
	await assert.rejects(attachment(store, { messageId: id, attachmentIndex: 0, includeData: true }), /download limit/);
});
