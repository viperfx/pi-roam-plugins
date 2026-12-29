// MIME attachments stay in the raw message. Parse them only when an archive reader asks,
// so existing archives need no migration and the original bytes remain untouched.
import PostalMime, { type Attachment } from "postal-mime";
import { sha256 } from "./crm-store.ts";
import { MAX_ATTACHMENT_COUNT, MAX_MIME_PART_COUNT } from "./limits.ts";

export {
	DEFAULT_ATTACHMENT_LIST_LIMIT,
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENT_INDEX,
	MAX_ATTACHMENT_LIST_LIMIT,
	MAX_ATTACHMENT_MESSAGE_BYTES,
	MAX_RAW_MESSAGE_BYTES,
} from "./limits.ts";

export interface AttachmentInfo {
	index: number;
	name: string;
	mimeType: string;
	bytes: number;
	sha256: string;
	disposition?: string;
	related?: boolean;
}

export interface ParsedAttachment extends AttachmentInfo {
	data: Uint8Array;
}

const DISPLAY_CONTROL = /[\u0085\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/;

function sanitizeDisplayText(value: string): string {
	return Array.from(value, (char) => {
		const code = char.codePointAt(0) ?? 0;
		return code < 32 || code === 127 || DISPLAY_CONTROL.test(char) ? "_" : char;
	}).join("");
}

function truncateText(value: string, max: number): string {
	// Schema string limits count code points as well as UTF-16 units. Truncate by
	// code point so a long emoji filename never ends in half a surrogate pair.
	return Array.from(value).slice(0, max).join("");
}

/**
 * Make a MIME filename safe to display and, when needed, to use as a local name.
 * The download tool still requires an explicit output path; this name is metadata,
 * not a server or workspace path supplied by the sender.
 */
export function safeAttachmentName(filename: string | null, index: number): string {
	const fallback = `attachment-${index + 1}`;
	const last = filename?.split(/[\\/]/).pop()?.trim();
	const cleaned = sanitizeDisplayText(last || fallback);
	const name = cleaned.replace(/^[.]+|[.]+$/g, "").trim();
	return truncateText(name || fallback, 255);
}

function contentBytes(attachment: Attachment): Uint8Array {
	const content = attachment.content;
	if (content instanceof Uint8Array) return new Uint8Array(content);
	if (content instanceof ArrayBuffer) return new Uint8Array(content);
	if (typeof content === "string") {
		// postal-mime normally returns ArrayBuffer with the default encoding. Keep
		// the other declared encodings correct if its API changes.
		return new Uint8Array(Buffer.from(content, attachment.encoding === "base64" ? "base64" : "utf8"));
	}
	throw new Error("Unsupported attachment content");
}

function infoOf(attachment: Attachment, index: number, data: Uint8Array): AttachmentInfo {
	return {
		index,
		name: safeAttachmentName(attachment.filename, index),
		mimeType: truncateText(
			sanitizeDisplayText((attachment.mimeType || "application/octet-stream").toLowerCase()),
			255,
		),
		bytes: data.byteLength,
		sha256: sha256(data),
		...(attachment.disposition
			? { disposition: truncateText(sanitizeDisplayText(attachment.disposition), 255) }
			: {}),
		...(attachment.related ? { related: true } : {}),
	};
}

/** Parse all MIME attachments in their original order. The caller applies size and result limits. */
export async function readAttachments(raw: Uint8Array): Promise<ParsedAttachment[]> {
	const mail = await new PostalMime({
		attachmentEncoding: "arraybuffer",
		maxPartCount: MAX_MIME_PART_COUNT,
	}).parse(raw);
	if (mail.attachments.length > MAX_ATTACHMENT_COUNT)
		throw new Error(`CRM message has more than ${MAX_ATTACHMENT_COUNT} attachments`);
	if (
		mail.attachments.some(
			(attachment) => attachment.mimeType === "text/calendar" || attachment.mimeType === "application/ics",
		)
	)
		throw new Error(
			"Calendar attachments are refused because postal-mime normalizes their content; no altered bytes or digest are returned.",
		);
	return mail.attachments.map((attachment, index) => {
		const data = contentBytes(attachment);
		return { ...infoOf(attachment, index, data), data };
	});
}

export function attachmentInfo(attachment: ParsedAttachment): AttachmentInfo {
	const { data: _data, ...info } = attachment;
	return info;
}
