// How a citation becomes a composer chip, and how its chip is found again to edit in place.
// A citation rides as a mention chip of the `CitationMention` type; its `subject` carries the passage, comment and a
// stable `cid`. Editing replaces the chip at its offset (a chip counts as one character in the composer's offset
// space), so the comment can change without losing the citation's place.

import { Composer, type ComposerActions, type ComposerValue } from "@earendil-works/elanor-react";
import type { MentionChip } from "@earendil-works/pi-roam/v1/web/mentions";
import { CitationMention, type CitationSubject, LABEL_CHARACTERS, oneLine } from "./contract.ts";

/** The pill's words and its `@<label>` when reverted: the comment, else the quote's start, else a fallback. */
export function citationLabel(subject: CitationSubject): string {
	const comment = subject.comment.trim();
	const line = oneLine(comment !== "" ? comment : subject.quote, LABEL_CHARACTERS);
	return line === "" ? "Citation" : line;
}

/** A fresh citation chip for the composer (a new editor id each time). */
export function citationChip(subject: CitationSubject): MentionChip {
	return {
		kind: "mention",
		id: crypto.randomUUID(),
		label: citationLabel(subject),
		type: CitationMention.name,
		// Checked against `CitationSubject` when the mention is sent; the chip holds it as JSON.
		subject: subject as MentionChip["subject"],
	};
}

/** Whether `segment` is a citation chip. */
export function isCitationChip(segment: ComposerValue<MentionChip>[number]): segment is MentionChip {
	return Composer.isChip(segment) && segment.kind === "mention" && segment.type === CitationMention.name;
}

/**
 * The offset of the citation with id `cid` in `value` (a chip is one character, a string its length), or -1 when it is
 * gone: where `insert` replaces it to edit its comment.
 */
export function offsetOfCitation(value: ComposerValue<MentionChip>, cid: string): number {
	let offset = 0;
	for (const segment of value) {
		if (typeof segment === "string") {
			offset += segment.length;
		} else {
			if (isCitationChip(segment) && (segment.subject as CitationSubject).cid === cid) return offset;
			offset += 1;
		}
	}
	return -1;
}

/** Removes the citation with id `cid` from the composer as one unit (Backspace/Delete on the pill); true if it was there. */
export function removeCitation(actions: ComposerActions<MentionChip>, cid: string): boolean {
	const offset = offsetOfCitation(actions.getValue(), cid);
	if (offset < 0) return false;
	actions.insert("", { at: { start: offset, end: offset + 1 } });
	return true;
}
