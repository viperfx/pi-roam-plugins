import type { Text } from "@codemirror/state";

const MAX_EXCERPT = 1200;

/** Bound raw text from a document or native input without cutting a surrogate pair at the cap. */
export function boundedExcerpt(source: string | Text, from: number, to: number) {
	if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= to || to > source.length) return null;
	const end = Math.min(to, from + MAX_EXCERPT);
	const text = (typeof source === "string" ? source.slice(from, end) : source.sliceString(from, end)).replace(
		/[\uD800-\uDBFF]$/u,
		"",
	);
	return text.trim() ? { text, truncated: end < to } : null;
}

/** Read only an explicit primary range, excluding any hidden prefix and visible-body select-all. */
export function selectedExcerpt(doc: Text, from: number, to: number, minFrom = 0) {
	if (!Number.isInteger(minFrom) || minFrom < 0 || minFrom > doc.length || !Number.isInteger(from) || from < 0)
		return null;
	const start = Math.max(from, minFrom);
	if (start === minFrom && to === doc.length) return null;
	const excerpt = boundedExcerpt(doc, start, to);
	if (!excerpt) return null;
	return {
		...excerpt,
		firstLine: doc.lineAt(start).number,
		lastLine: doc.lineAt(start + excerpt.text.length - 1).number,
	};
}

/** Keep likely credential-bearing files and common credential blocks/assignments out of excerpts. */
export function mayShareExcerpt(path: string, text: string): boolean {
	const name = path.split(/[/\\]/).pop() ?? "";
	return (
		!/^\.?(?:env(?:\.|$)|netrc$|npmrc$|pypirc$|credentials(?:\.|$)|secrets?(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)$)|\.(?:key|pem|p12|pfx)$/i.test(
			name,
		) &&
		!/-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:password|passwd|secret|api[_-]?key|(?:access[_-]?)?token)\b["']?\s*[:=]/i.test(
			text,
		)
	);
}
