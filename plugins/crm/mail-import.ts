/**
 * Mail import — .eml and .mbox in, blobs and derived rows out.
 *
 * Import does not filter messages. The raw archive is the source of record;
 * contact status is a separate derived judgement. A message from a contact
 * marked `cold` therefore remains available for later search and reindexing.
 *
 * Contacts are created for every address seen and start as `unreviewed`.
 * `triageEvidence()` in crm-store then proposes a status from the mail itself.
 *
 * mbox is read incrementally. A Takeout export runs to gigabytes and there is
 * no reason to hold one in memory.
 */

import { createReadStream } from "node:fs";
import { open, readFile } from "node:fs/promises";
import PostalMime, { type Email } from "postal-mime";
import type { CrmStore, DerivedMessage, Direction } from "./crm-store.ts";

/** Machine-sent markers. Enthusiasm in the copy does not make it personal. */
const BULK_HEADERS = [
	"list-unsubscribe",
	"list-id",
	"precedence",
	"auto-submitted",
	"x-campaign-id",
	"x-mailer-lid",
	"feedback-id",
];

const NO_REPLY = /(^|[._-])(no[._-]?reply|donotreply|do[._-]not[._-]reply|notifications?|mailer|bounce)([._-]|@|$)/i;

/** An address that announces it is not a person. Take it at its word. */
export function isNoReplyAddress(address: string): boolean {
	return NO_REPLY.test(address);
}

export interface ParseOptions {
	/** Your own addresses, lowercased. Required for direction. */
	identities?: Set<string>;
}

export async function parseMessage(
	raw: Uint8Array,
	options: ParseOptions = {},
): Promise<DerivedMessage & { names?: Record<string, string> }> {
	const mail = await new PostalMime().parse(raw);
	const date = mail.date && Date.parse(mail.date);

	const from = mail.from?.address?.toLowerCase() ?? null;
	const recipients = [...(mail.to ?? []), ...(mail.cc ?? [])]
		.map((a) => a.address?.toLowerCase())
		.filter(Boolean) as string[];

	// Display names, kept per address. For relay InMail and every ATS relay
	// the address is an opaque token and this is the only trace of who the
	// person actually is. Not persisted on the message beyond the sender; used
	// to name contacts at import.
	const names: Record<string, string> = Object.create(null);
	for (const a of [mail.from, ...(mail.to ?? []), ...(mail.cc ?? [])]) {
		const address = a?.address?.toLowerCase();
		const name = a?.name?.trim();
		if (address && name && name.toLowerCase() !== address) names[address] = name;
	}

	const mine = options.identities ?? new Set<string>();
	let direction: Direction | null = null;
	if (from && mine.has(from)) direction = "out";
	else if (recipients.some((a) => mine.has(a))) direction = "in";

	const headerKeys = new Set(mail.headers.map((h) => h.key.toLowerCase()));
	const precedence = mail.headers.find((h) => h.key.toLowerCase() === "precedence")?.value?.toLowerCase();

	const isBulk =
		BULK_HEADERS.some((h) => h !== "precedence" && headerKeys.has(h)) ||
		(precedence !== undefined && /bulk|list|junk/.test(precedence)) ||
		(from !== null && NO_REPLY.test(from));

	return {
		messageId: stripAngles(mail.messageId),
		threadId: threadKey(mail),
		direction,
		from,
		fromName: from ? (names[from] ?? null) : null,
		to: recipients.join(", ") || null,
		subject: mail.subject ?? null,
		sentAt: typeof date === "number" && Number.isFinite(date) ? new Date(date).toISOString() : null,
		bodyText: mail.text ?? stripHtml(mail.html),
		hasAttachments: (mail.attachments?.length ?? 0) > 0,
		isBulk,
		names,
	};
}

function stripAngles(value?: string | null): string | null {
	if (!value) return null;
	return value.replace(/^<|>$/g, "") || null;
}

/**
 * Thread key: the root of the References chain when there is one, otherwise
 * the message's own id. Cheap, and right for anything that threads properly.
 */
function threadKey(mail: Email): string | null {
	const references: string | undefined = mail.headers.find((h) => h.key.toLowerCase() === "references")?.value;
	const first = references?.match(/<([^>]+)>/)?.[1];
	if (first) return first;
	const inReplyTo = mail.headers.find((h) => h.key.toLowerCase() === "in-reply-to")?.value;
	return stripAngles(inReplyTo?.match(/<([^>]+)>/)?.[1]) ?? stripAngles(mail.messageId);
}

function stripHtml(html?: string | null): string | null {
	if (!html) return null;
	return (
		html
			.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
			.replace(/<[^>]+>/g, " ")
			.replace(/&nbsp;/g, " ")
			.replace(/\s+/g, " ")
			.trim() || null
	);
}

/**
 * Split an mbox into messages without reading it whole.
 *
 * The separator is a line beginning "From " at the start of a message. mboxrd
 * escapes any such line in the body as ">From ", which is undone here.
 */
export async function* iterateMbox(path: string, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
	let buffer = "";
	let current: string | null = null;

	const flush = (): Uint8Array | null => {
		if (current === null) return null;
		const body = current.replace(/^>(>*From )/gm, "$1");
		current = null;
		return body.trim() ? Buffer.from(body, "latin1") : null;
	};

	for await (const chunk of createReadStream(path, { encoding: "latin1", signal })) {
		buffer += chunk;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";

		for (const line of lines) {
			if (/^From \S+ /.test(line) || (current === null && /^From /.test(line))) {
				const done = flush();
				if (done) yield done;
				current = "";
				continue;
			}
			if (current !== null) current += `${line}\n`;
		}
	}

	if (buffer && current !== null) current += buffer;
	const last = flush();
	if (last) yield last;
}

export interface ImportResult {
	file: string;
	seen: number;
	imported: number;
	duplicates: number;
	failed: number;
}

/**
 * Is this an mbox? Decided by content, not by name.
 *
 * Apple Mail exports a directory called `Career.mbox` containing a file called
 * `mbox` with no extension at all, so the extension is not something that can
 * be relied on. An mbox always opens with a `From ` separator line.
 */
export async function looksLikeMbox(path: string): Promise<boolean> {
	if (/\.eml$/i.test(path)) return false;
	if (/\.mbox$/i.test(path)) return true;
	const file = await open(path, "r");
	try {
		const buf = Buffer.alloc(512);
		const { bytesRead } = await file.read(buf, 0, buf.length, 0);
		return /^From \S+ /.test(buf.toString("ascii", 0, bytesRead));
	} finally {
		await file.close();
	}
}

/**
 * Import one .eml or .mbox. Safe to re-run: dedup is on content hash and
 * Message-ID, so overlapping exports cost time and nothing else.
 */
export async function importFile(
	store: CrmStore,
	path: string,
	signal?: AbortSignal,
	sourceName = path,
): Promise<ImportResult> {
	const identities = new Set(store.identities());
	const result: ImportResult = { file: sourceName, seen: 0, imported: 0, duplicates: 0, failed: 0 };

	const isMbox = await looksLikeMbox(path);
	const source = isMbox
		? iterateMbox(path, signal)
		: (async function* () {
				yield await readFile(path, { signal });
			})();

	for await (const raw of source) {
		signal?.throwIfAborted();
		result.seen++;
		let derived: Awaited<ReturnType<typeof parseMessage>>;
		try {
			derived = await parseMessage(raw, { identities });
		} catch {
			// A malformed message is still worth keeping. Reindex can try again.
			derived = {};
		}
		signal?.throwIfAborted();
		try {
			const inserted = store.db.transaction(() => {
				const { inserted } = store.putRaw(raw, derived, sourceName);
				if (inserted) recordAddresses(store, derived, derived.names);
				return inserted;
			})();
			if (inserted) result.imported++;
			else result.duplicates++;
		} catch {
			result.failed++;
		}
	}

	return result;
}

/** Every address seen becomes a contact, unreviewed, pending triage. */
function recordAddresses(store: CrmStore, derived: DerivedMessage, names: Record<string, string> = {}): void {
	const mine = new Set(store.identities());
	const seen = [derived.from, ...(derived.to?.split(", ") ?? [])].filter(Boolean) as string[];
	for (const address of seen) {
		const email = address.toLowerCase();
		if (mine.has(email)) continue;
		const known = store.contactByAddress(email);
		const better = names[email];
		if (known !== null) {
			// A real display name beats one invented from the address, and later
			// mail routinely carries one the first message did not. Only the name
			// this address produced is replaced: a merged person keeps theirs.
			const row = store.db.query<{ name: string }, [number]>("SELECT name FROM contacts WHERE id = ?").get(known);
			if (better && row && row.name === nameFromAddress(email)) {
				store.db.prepare("UPDATE contacts SET name = ? WHERE id = ?").run(better, known);
			}
			continue;
		}
		store.upsertContact(better ?? nameFromAddress(email), { email, source: "mail import" });
	}
}

/** "alex.example@example.com" → "Alex Example", pending anything better. */
export function nameFromAddress(email: string): string {
	const local = email.split("@")[0] ?? email;
	const words = local.split(/[._-]+/).filter(Boolean);
	if (!words.length) return email;
	return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}
